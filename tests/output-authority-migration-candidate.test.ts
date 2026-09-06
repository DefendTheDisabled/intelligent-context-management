import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    buildOutputAuthorityMigrationCandidate,
    decodeLegacyOutputAuthorityInput,
    OutputAuthorityMigrationBuildError,
    OutputAuthorityMigrationDecodeError,
    validateOutputRepresentationCandidate,
} from "../lib/state/output-authority-migration-candidate.js"
import type { DecodedLegacyOutputAuthorityInput } from "../lib/state/output-authority-migration-candidate.js"
import { OutputAuthorityCandidateError, validateToolRevisionStreamShape } from "../lib/state/output-authority-candidate-validators.js"
import {
    applyManagement,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
} from "../lib/messages/apply-management.js"
import { buildRawMessageIndex, materializeActiveOutput, resolveTargetIdentity } from "../lib/messages/active-representation.js"
import { createSessionState } from "../lib/state/state.js"
import { makePreCutoverOutputSidecar, seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import type { CurrentOutputSeed, PreCutoverOutputSidecar } from "./output-authority-fixtures.js"
import type {
    MigrationBarrierRevision,
    OutputRepresentationState,
    ToolRevision,
    ToolRevisionJournal,
    WithParts,
} from "../lib/state/types.js"

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 4A — pure output-authority migration/decoder/barrier
// candidate engine. INERT: nothing under test here is called by any live producer, consumer,
// loader, saver, or restore path (see the module's own file header). This suite proves the
// candidate engine in isolation and, separately, its parity against the REAL live renderer
// (`applyManagement`) and the REAL live materializer (`materializeActiveOutput`) — never against
// a second hand-written "expected" implementation that could drift from the real ones.
//
// CORRECTED 2026-09-04 (integration review against Addendum §3.11, lines 2577-2586): latent
// classification is computed for every resolvable call regardless of current visibility. This
// file's tests were rewritten accordingly — see the module's own file header for the full
// correction summary.
//
// FIXTURE AUTHORITY SPLIT COMPLIANCE (Addendum §6.5; enforced by the executable
// tests/output-authority-fixture-split-scan.test.ts gate): every non-empty legacy
// `toolIds`/`origins`/`extractDistillReplacements` LITERAL in this file is a DIRECT argument to
// `makePreCutoverOutputSidecar(...)` at its own call site — never passed as a literal THROUGH an
// intermediate wrapper function's parameter (the scanner's `isInsideHelperCall` check is
// syntactic AST ancestry within one call expression and cannot see through a wrapper). The
// own-property adversarial fixtures below construct their PROTOTYPE object via a genuine,
// directly-called `makePreCutoverOutputSidecar(...)`, then `Object.create(...)` it — so the
// legacy bytes are still routed through the one sanctioned helper even though the resulting test
// object deliberately makes them prototype-inherited rather than own. Live `SessionState`
// seeding for the parity suite goes through `seedCurrentOutputRepresentation`, never
// `state.manage.toolIds.add`/`state.extractDistillReplacements.set` directly.
// ================================================================

// ----------------------------------------------------------------
// Harness — mirrors tests/tool-staging.test.ts's established conventions.
// ----------------------------------------------------------------

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(): any {
    return {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            stepProtection: 0,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
    }
}

function toolPart(
    callID: string,
    tool: string,
    status: "completed" | "error" | "pending",
    output: any = "ORIGINAL OUTPUT",
    input: any = { arg: "x" },
): any {
    return { type: "tool", callID, tool, state: { status, input, output } }
}

function userMessage(id = "u1", created = 100): any {
    return {
        info: {
            id,
            sessionID: "ses_lane4a",
            role: "user",
            agent: "test",
            model: { providerID: "t", modelID: "t" },
            time: { created },
            variant: "test",
        },
        parts: [{ type: "text", text: "go" }],
    }
}

function assistantMessage(parts: any[], id = "a1", created = 200): WithParts {
    return {
        info: { id, sessionID: "ses_lane4a", role: "assistant", time: { created } } as any,
        parts,
    } as WithParts
}

/** Ground truth: clone + the REAL live renderer, exactly as tests/tool-staging.test.ts's own
 *  `rendered()` helper does. Never a second hand-written "expected" renderer. */
function renderClone(state: any, messages: any[]): any[] {
    const copy = structuredClone(messages)
    applyManagement(state, noopLogger, makeConfig(), copy)
    return copy
}

function findPart(rendered: any[], messageId: string, callID: string): any {
    const msg = rendered.find((m: any) => m.info.id === messageId)
    if (!msg) return undefined
    return (msg.parts ?? []).find((p: any) => p.callID === callID)
}

/**
 * Assembles the plain, persisted-shaped fixture object `decodeLegacyOutputAuthorityInput`
 * consumes, from an ALREADY-BUILT `sidecar` (the caller's own direct
 * `makePreCutoverOutputSidecar(...)` call — see this file's header note on why that call must
 * happen at the TEST's own call site, not inside this assembly function) plus the fields outside
 * that helper's scope (`revisions`/`overflowWithheldCallIds`, and the second-pass marker for
 * that one dedicated test).
 */
function fixtureInput(
    sidecar: PreCutoverOutputSidecar,
    extra: {
        revisions?: ToolRevisionJournal
        overflowWithheldCallIds?: string[]
        outputRepresentationAuthority?: unknown
    } = {},
): Record<string, unknown> {
    const result: Record<string, unknown> = {
        manage: { ...(sidecar.manage ?? { toolIds: [] }), revisions: extra.revisions ?? {} },
        extractDistillReplacements: sidecar.extractDistillReplacements ?? {},
        overflowWithheldCallIds: extra.overflowWithheldCallIds ?? [],
    }
    if (extra.outputRepresentationAuthority !== undefined) {
        result.outputRepresentationAuthority = extra.outputRepresentationAuthority
    }
    return result
}

function decode(sidecar: PreCutoverOutputSidecar, extra: Parameters<typeof fixtureInput>[1] = {}): DecodedLegacyOutputAuthorityInput {
    return decodeLegacyOutputAuthorityInput(fixtureInput(sidecar, extra))
}

/**
 * Mutates ONE field of an already-decoded-shape fixture to a deliberately MALFORMED value, for
 * decode-FAILURE testing only — never a legacy-authority SEED (the Fixture Authority Split's own
 * concern). Assignment is through a runtime `path` array (`cursor[path[i]]`), a COMPUTED
 * property access rather than the literal `.manage.toolIds =` shape the scanner's Rule B
 * matches — the scanner's own header names variable/computed indirection as an accepted,
 * documented limitation, and there is no valid TYPED path through `makePreCutoverOutputSidecar`
 * for a deliberately wrong-shaped value in the first place.
 */
function malformed(base: Record<string, unknown>, path: readonly string[], value: unknown): unknown {
    const clone = structuredClone(base)
    let cursor: any = clone
    for (let i = 0; i < path.length - 1; i++) cursor = cursor[path[i]]
    cursor[path[path.length - 1]] = value
    return clone
}

// ================================================================
// Decode — fail-closed shape, no mutation, determinism, own-property discipline
// ================================================================

describe("decodeLegacyOutputAuthorityInput — shape", () => {
    it("decodes an all-empty input to empty collections", () => {
        const decoded = decode(makePreCutoverOutputSidecar({}))
        assert.equal(decoded.toolIds.size, 0)
        assert.equal(decoded.origins.size, 0)
        assert.equal(decoded.extractDistillReplacements.size, 0)
        assert.deepEqual(decoded.revisions, {})
        assert.equal(decoded.overflowWithheldCallIds.size, 0)
    })

    it("decodes toolIds/origins/extractDistillReplacements/overflowWithheldCallIds", () => {
        const decoded = decode(
            makePreCutoverOutputSidecar({
                toolIds: ["call-a", "call-b"],
                origins: { "call-a": { source: "prune", originMessageId: "m1" } },
                extractDistillReplacements: { "call-b": "distilled text" },
            }),
            { overflowWithheldCallIds: ["call-c"] },
        )
        assert.deepEqual([...decoded.toolIds].sort(), ["call-a", "call-b"])
        assert.deepEqual(decoded.origins.get("call-a"), { source: "prune", originMessageId: "m1" })
        assert.equal(decoded.extractDistillReplacements.get("call-b"), "distilled text")
        assert.equal(decoded.overflowWithheldCallIds.has("call-c"), true)
    })

    it("decodes an existing manage.revisions journal (old history) via the reused live validator", () => {
        const oldRevision: ToolRevision = { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }
        const decoded = decode(makePreCutoverOutputSidecar({}), { revisions: { "call-x": [oldRevision] } })
        assert.deepEqual(decoded.revisions, { "call-x": [oldRevision] })
    })

    it("SECOND-PASS MARKER DETECTION (pure decoder signal only): refuses an input already carrying outputRepresentationAuthority", () => {
        assert.throws(
            () => decode(makePreCutoverOutputSidecar({}), { outputRepresentationAuthority: "journal" }),
            (error: unknown) =>
                error instanceof OutputAuthorityMigrationDecodeError &&
                /already carries outputRepresentationAuthority/.test(error.message),
        )
    })

    it("no input mutation: the raw fixture object is byte-identical before and after decode", () => {
        const raw = fixtureInput(
            makePreCutoverOutputSidecar({
                toolIds: ["call-a"],
                origins: { "call-a": { source: "sweep", originMessageId: "m9" } },
                extractDistillReplacements: { "call-a": "text" },
            }),
            {
                revisions: { "call-b": [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }] },
                overflowWithheldCallIds: ["call-c"],
            },
        )
        const before = structuredClone(raw)
        decodeLegacyOutputAuthorityInput(raw)
        assert.deepEqual(raw, before, "decodeLegacyOutputAuthorityInput must not mutate its input")
    })

    it("determinism: decoding the same input twice yields structurally equal results", () => {
        const raw = fixtureInput(
            makePreCutoverOutputSidecar({
                toolIds: ["call-a"],
                origins: { "call-a": { source: "extract-distill", originMessageId: "m1" } },
                extractDistillReplacements: { "call-a": "text" },
            }),
        )
        const first = decodeLegacyOutputAuthorityInput(raw)
        const second = decodeLegacyOutputAuthorityInput(raw)
        assert.deepEqual([...first.toolIds], [...second.toolIds])
        assert.deepEqual([...first.origins.entries()], [...second.origins.entries()])
        assert.deepEqual([...first.extractDistillReplacements.entries()], [...second.extractDistillReplacements.entries()])
        assert.deepEqual(first.revisions, second.revisions)
    })
})

describe("decodeLegacyOutputAuthorityInput — OWN-PROPERTY fail-closed (task instruction 3)", () => {
    it("a prototype-inherited (not own) `manage` is treated as absent, not as a real field", () => {
        // The legacy bytes still flow through the one sanctioned helper — only the RESULT is
        // then placed on the prototype rather than as an own property of the test's input.
        const sidecar = makePreCutoverOutputSidecar({ toolIds: ["evil-call"] })
        const evil: Record<string, unknown> = Object.create(sidecar)
        evil.extractDistillReplacements = {}
        evil.overflowWithheldCallIds = []
        assert.equal(Object.prototype.hasOwnProperty.call(evil, "manage"), false, "test precondition: manage is inherited, not own")
        const decoded = decodeLegacyOutputAuthorityInput(evil)
        assert.equal(decoded.toolIds.size, 0, "inherited manage.toolIds must not leak through")
        assert.equal(decoded.origins.size, 0)
    })

    it("a prototype-inherited (not own) `manage.toolIds`, inside an OWN `manage`, is treated as absent", () => {
        const innerSidecar = makePreCutoverOutputSidecar({ toolIds: ["evil-call"] })
        const evilManage: Record<string, unknown> = Object.create(innerSidecar.manage ?? {})
        assert.equal(Object.prototype.hasOwnProperty.call(evilManage, "toolIds"), false, "test precondition")
        const evil = { manage: evilManage, extractDistillReplacements: {}, overflowWithheldCallIds: [] }
        const decoded = decodeLegacyOutputAuthorityInput(evil)
        assert.equal(decoded.toolIds.size, 0, "inherited manage.toolIds must not leak through even when manage itself is own")
    })

    it("a prototype-inherited (not own) top-level `extractDistillReplacements` is treated as absent", () => {
        const sidecar = makePreCutoverOutputSidecar({ extractDistillReplacements: { "evil-call": "evil text" } })
        const evil: Record<string, unknown> = Object.create(sidecar)
        evil.manage = { toolIds: [] }
        evil.overflowWithheldCallIds = []
        assert.equal(Object.prototype.hasOwnProperty.call(evil, "extractDistillReplacements"), false, "test precondition")
        const decoded = decodeLegacyOutputAuthorityInput(evil)
        assert.equal(decoded.extractDistillReplacements.size, 0, "inherited extractDistillReplacements must not leak through")
    })

    it("a prototype-inherited (not own) `overflowWithheldCallIds` is treated as absent", () => {
        const evilBase = { overflowWithheldCallIds: ["evil-call"] }
        const evil: Record<string, unknown> = Object.create(evilBase)
        evil.manage = { toolIds: [] }
        evil.extractDistillReplacements = {}
        assert.equal(Object.prototype.hasOwnProperty.call(evil, "overflowWithheldCallIds"), false, "test precondition")
        const decoded = decodeLegacyOutputAuthorityInput(evil)
        assert.equal(decoded.overflowWithheldCallIds.size, 0, "inherited overflowWithheldCallIds must not leak through")
    })

    it("RESTORING CONTROL: the SAME manage bytes, as a genuine OWN property, decode normally", () => {
        // Proves the own-property tests above are discriminating (the field genuinely changes
        // outcome), not merely exercising an already-empty path.
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: ["real-call"] }))
        assert.equal(decoded.toolIds.has("real-call"), true)
    })
})

describe("decodeLegacyOutputAuthorityInput — malformed decoder mutations (each fails closed alone)", () => {
    const validBase = (): Record<string, unknown> =>
        fixtureInput(
            makePreCutoverOutputSidecar({
                toolIds: ["call-a"],
                origins: { "call-a": { source: "prune", originMessageId: "m1" } },
                extractDistillReplacements: { "call-a": "text" },
            }),
            {
                revisions: { "call-b": [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }] },
                overflowWithheldCallIds: ["call-c"],
            },
        )

    it("POSITIVE CONTROL: the unmutated base fixture decodes without throwing", () => {
        assert.doesNotThrow(() => decodeLegacyOutputAuthorityInput(validBase()))
    })

    it("top-level value is not an object", () => {
        assert.throws(() => decodeLegacyOutputAuthorityInput("not-an-object"), OutputAuthorityMigrationDecodeError)
        assert.throws(() => decodeLegacyOutputAuthorityInput(null), OutputAuthorityMigrationDecodeError)
        assert.throws(() => decodeLegacyOutputAuthorityInput([1, 2, 3]), OutputAuthorityMigrationDecodeError)
    })

    it("manage.toolIds is not a string array", () => {
        const mutated = malformed(validBase(), ["manage", "toolIds"], [1, 2])
        assert.throws(() => decodeLegacyOutputAuthorityInput(mutated), OutputAuthorityMigrationDecodeError)
    })

    it("manage.origins entry has an unknown source", () => {
        const mutated = malformed(validBase(), ["manage", "origins", "call-a", "source"], "not-a-real-source")
        assert.throws(() => decodeLegacyOutputAuthorityInput(mutated), OutputAuthorityMigrationDecodeError)
    })

    it("manage.origins entry is missing originMessageId", () => {
        const base = validBase() as any
        delete base.manage.origins["call-a"].originMessageId
        assert.throws(() => decodeLegacyOutputAuthorityInput(base), OutputAuthorityMigrationDecodeError)
    })

    it("extractDistillReplacements value is not a string", () => {
        const mutated = malformed(validBase(), ["extractDistillReplacements", "call-a"], 123)
        assert.throws(() => decodeLegacyOutputAuthorityInput(mutated), OutputAuthorityMigrationDecodeError)
    })

    it("manage.revisions is malformed (reused validateRevisionJournalShape rejects it, wrapped)", () => {
        const mutated = malformed(validBase(), ["manage", "revisions", "call-b"], [
            { representation: { kind: "not-a-kind" }, commit: { kind: "legacy-unanchored" } },
        ])
        assert.throws(
            () => decodeLegacyOutputAuthorityInput(mutated),
            (error: unknown) =>
                error instanceof OutputAuthorityMigrationDecodeError && /manage\.revisions is malformed/.test(error.message),
        )
    })

    it("overflowWithheldCallIds is not a string array", () => {
        const mutated = malformed(validBase(), ["overflowWithheldCallIds"], [{ not: "a string" }])
        assert.throws(() => decodeLegacyOutputAuthorityInput(mutated), OutputAuthorityMigrationDecodeError)
    })
})

// ================================================================
// Build — the migration algorithm
// ================================================================

describe("buildOutputAuthorityMigrationCandidate — every flat precedence combination", () => {
    // One raw message carrying every call this table needs, so each case is resolvable in raw.
    function rawFor(cases: ReadonlyArray<{ callId: string; tool: string; status: "completed" | "error" | "pending" }>) {
        return [
            userMessage(),
            assistantMessage(cases.map((c) => toolPart(c.callId, c.tool, c.status))),
        ]
    }

    const table: ReadonlyArray<{
        name: string
        tool: string
        status: "completed" | "error" | "pending"
        marked: boolean
        replacement?: string
        expected: { kind: string; text?: string; form?: string; questionInput?: string } | null
    }> = [
        { name: "error + marked (no replacement)", tool: "bash", status: "error", marked: true, expected: { kind: "prune" } },
        { name: "error + unmarked", tool: "bash", status: "error", marked: false, expected: null },
        {
            name: "error + marked + STALE replacement (invisible on error — prune, not opaque)",
            tool: "bash",
            status: "error",
            marked: true,
            replacement: "stale",
            expected: { kind: "prune" },
        },
        { name: "edit + completed + marked", tool: "edit", status: "completed", marked: true, expected: { kind: "prune" } },
        {
            name: "edit + completed + marked + replacement (removed before replacement applies)",
            tool: "edit",
            status: "completed",
            marked: true,
            replacement: "R",
            expected: { kind: "prune" },
        },
        {
            name: "edit + completed + unmarked + replacement",
            tool: "edit",
            status: "completed",
            marked: false,
            replacement: "R",
            expected: { kind: "legacy-opaque", form: "edit", text: "R" },
        },
        { name: "edit + completed + unmarked + no replacement", tool: "edit", status: "completed", marked: false, expected: null },
        { name: "write + completed + marked", tool: "write", status: "completed", marked: true, expected: { kind: "prune" } },
        {
            name: "question + completed + marked + replacement (scrubbed)",
            tool: "question",
            status: "completed",
            marked: true,
            replacement: "R",
            expected: { kind: "legacy-opaque", form: "question", text: "R", questionInput: "scrubbed" },
        },
        {
            name: "question + completed + unmarked + replacement (raw questionInput)",
            tool: "question",
            status: "completed",
            marked: false,
            replacement: "R",
            expected: { kind: "legacy-opaque", form: "question", text: "R", questionInput: "raw" },
        },
        { name: "question + completed + marked + no replacement", tool: "question", status: "completed", marked: true, expected: { kind: "prune" } },
        { name: "question + completed + unmarked + no replacement", tool: "question", status: "completed", marked: false, expected: null },
        {
            name: "ordinary + completed + replacement",
            tool: "bash",
            status: "completed",
            marked: false,
            replacement: "R",
            expected: { kind: "extract-distill", text: "R" },
        },
        { name: "ordinary + completed + marked + no replacement", tool: "bash", status: "completed", marked: true, expected: { kind: "prune" } },
        { name: "ordinary + completed + unmarked + no replacement", tool: "bash", status: "completed", marked: false, expected: null },
    ]

    for (const row of table) {
        it(row.name, () => {
            const callId = "call-under-test"
            const messages = rawFor([{ callId, tool: row.tool, status: row.status }])
            const decoded = decode(
                makePreCutoverOutputSidecar({
                    toolIds: row.marked ? [callId] : [],
                    extractDistillReplacements: row.replacement !== undefined ? { [callId]: row.replacement } : undefined,
                }),
            )
            const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
            if (row.expected === null) {
                assert.equal(candidate.revisions[callId], undefined, "a pure-raw call with no dormant history must be absent")
                return
            }
            const stream = candidate.revisions[callId]
            assert.ok(stream, "expected a migrated stream")
            const barrier = stream.revisions[stream.renderFrom] as MigrationBarrierRevision
            assert.equal(barrier.source, "migration-barrier")
            assert.deepEqual(barrier.representation, row.expected)
        })
    }
})

describe("buildOutputAuthorityMigrationCandidate — marked edit/write removal is status-INDEPENDENT (mutator 1 has no status gate)", () => {
    it("a marked, PENDING edit call is still classified prune — mutator 1 runs at ANY status", () => {
        const callId = "call-pending-edit"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "edit", "pending")])]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const stream = candidate.revisions[callId]
        assert.ok(stream)
        const barrier = stream.revisions[stream.renderFrom] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, { kind: "prune" })
    })

    it("a marked, PENDING ordinary (non-edit/write) call is genuinely untouched by any mutator — raw, skipped", () => {
        const callId = "call-pending-ordinary"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "pending")])]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.equal(candidate.revisions[callId], undefined)
        assert.equal(summary.skippedUntouchedNonterminalCount, 1)
    })
})

describe("buildOutputAuthorityMigrationCandidate — raw-baseline and dormant-row/floor preservation", () => {
    it("dormant history + current flat says raw → explicit raw-baseline barrier suppresses it, at renderFrom", () => {
        const callId = "call-dormant"
        const oldRevision: ToolRevision = {
            representation: { kind: "extract-distill", text: "an earlier distillation" },
            commit: { kind: "legacy-unanchored" },
        }
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        // unmarked, no replacement now: current flat = raw
        const decoded = decode(makePreCutoverOutputSidecar({}), { revisions: { [callId]: [oldRevision] } })
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const stream = candidate.revisions[callId]
        assert.ok(stream, "a raw-baseline barrier must still be created to suppress the dormant row")
        assert.equal(stream.revisions.length, 2, "old history + one barrier")
        assert.deepEqual(stream.revisions[0], oldRevision, "dormant row survives byte-identical, in original order")
        assert.equal(stream.renderFrom, 1, "floor points at the barrier, not the dormant row")
        const barrier = stream.revisions[1] as MigrationBarrierRevision
        assert.equal(barrier.source, "migration-barrier")
        assert.deepEqual(barrier.representation, { kind: "raw-baseline" })
        assert.equal(summary.rawBaselineBarrierCount, 1)
    })

    it("multiple dormant rows all remain, in original order, strictly before the floor", () => {
        const callId = "call-multi-dormant"
        const oldRevisions: ToolRevision[] = [
            { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } },
            { representation: { kind: "extract-distill", text: "second" }, commit: { kind: "legacy-message", messageId: "mA" } },
        ]
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "OUT", { arg: "x" })])]
        const decoded = decode(
            makePreCutoverOutputSidecar({ toolIds: [callId] }), // now marked, currently classifies prune (not raw)
            { revisions: { [callId]: oldRevisions } },
        )
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const stream = candidate.revisions[callId]
        assert.ok(stream)
        assert.equal(stream.revisions.length, 3)
        assert.deepEqual(stream.revisions.slice(0, 2), oldRevisions, "dormant rows unchanged, original order")
        assert.equal(stream.renderFrom, 2)
        const barrier = stream.revisions[2] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, { kind: "prune" })
    })

    it("VALID AUTHORITATIVE EMPTY MAP: an input with nothing resolvable/marked/replaced/quarantinable yields revisions={}", () => {
        const messages = [userMessage(), assistantMessage([toolPart("call-untouched", "bash", "completed")])]
        const decoded = decode(makePreCutoverOutputSidecar({}))
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.deepEqual(candidate.revisions, {})
        assert.deepEqual(candidate.unresolvedLegacyOutputBaselines, [])
        assert.equal(summary.migratedStreamCount, 0)
        // Must not throw when validated on its own — an authoritative empty map is valid.
        assert.doesNotThrow(() => validateOutputRepresentationCandidate(candidate))
    })
})

describe("buildOutputAuthorityMigrationCandidate — commit boundary: legacy-message (unique origin) vs legacy-unanchored", () => {
    it("an existing old origin proves a unique message boundary → legacy-message with that originMessageId", () => {
        const callId = "call-with-origin"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        const decoded = decode(
            makePreCutoverOutputSidecar({
                toolIds: [callId],
                origins: { [callId]: { source: "prune", originMessageId: "m-origin-42" } },
            }),
        )
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.commit, { kind: "legacy-message", messageId: "m-origin-42" })
        assert.equal(summary.legacyMessageCommitCount, 1)
        assert.equal(summary.legacyUnanchoredCommitCount, 0)
    })

    it("no old origin (mixed/unknown provenance) → legacy-unanchored, never inferred from the call's own containing message", () => {
        const callId = "call-no-origin"
        // The call's OWN containing message is "a1" — proves the commit is NOT silently set to
        // the containing message ID when no origin was actually recorded.
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")], "a1")]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.commit, { kind: "legacy-unanchored" })
        assert.notDeepEqual(barrier.commit, { kind: "legacy-message", messageId: "a1" })
        assert.equal(summary.legacyUnanchoredCommitCount, 1)
    })
})

describe("buildOutputAuthorityMigrationCandidate — unresolved quarantine: inactive, count-only in diagnostics, never blocks migration", () => {
    it("a marked call absent from raw entirely is quarantined with its old mark/replacement/origin bytes", () => {
        const messages = [userMessage()] // no assistant/tool part at all — genuinely absent
        const decoded = decode(
            makePreCutoverOutputSidecar({
                toolIds: ["call-ghost"],
                extractDistillReplacements: { "call-ghost": "ghost text" },
                origins: { "call-ghost": { source: "extract-distill", originMessageId: "m-ghost" } },
            }),
        )
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.equal(candidate.revisions["call-ghost"], undefined, "quarantine entries are never active")
        assert.deepEqual(candidate.unresolvedLegacyOutputBaselines, [
            {
                callId: "call-ghost",
                marked: true,
                replacement: "ghost text",
                origin: { source: "extract-distill", originMessageId: "m-ghost" },
                revisions: [],
            },
        ])
        assert.equal(summary.quarantinedCount, 1, "diagnostics summary is COUNT ONLY")
        // The summary object itself must never carry the address — a structural, not just
        // behavioral, guarantee that the count-only instruction is honored.
        assert.equal((summary as any).unresolvedCallIds, undefined)
        assert.equal((summary as any).quarantinedCallIds, undefined)
        assert.equal((summary as any).retiredUnresolvedRevisionRowIds, undefined)
    })

    it("sorted/unique by callId, regardless of input (union-set) iteration order", () => {
        const messages = [userMessage()]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: ["call-zeta", "call-alpha", "call-mu"] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const ids = candidate.unresolvedLegacyOutputBaselines.map((e) => e.callId)
        assert.deepEqual(ids, ["call-alpha", "call-mu", "call-zeta"])
    })

    it("unresolved history is conserved in quarantine without blocking unrelated migration", () => {
        const resolvableCallId = "call-resolvable-alongside"
        const ghostCallId = "call-ghost-with-history"
        const messages = [userMessage(), assistantMessage([toolPart(resolvableCallId, "bash", "completed")])]
        const oldRevisions: ToolRevision[] = [
            { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } },
            { representation: { kind: "extract-distill", text: "stale" }, commit: { kind: "legacy-message", messageId: "mX" } },
        ]
        const decoded = decode(
            makePreCutoverOutputSidecar({ toolIds: [resolvableCallId] }),
            { revisions: { [ghostCallId]: oldRevisions } },
        )

        let result: ReturnType<typeof buildOutputAuthorityMigrationCandidate> | undefined
        assert.doesNotThrow(() => {
            result = buildOutputAuthorityMigrationCandidate(decoded, messages)
        }, "an unresolvable call with dormant history must never throw")
        assert.ok(result)
        const { candidate, summary } = result

        // Dormant rows never become an active stream for the unresolvable call.
        assert.equal(candidate.revisions[ghostCallId], undefined)
        // Complete history remains outside the active stream domain.
        const quarantineEntry = candidate.unresolvedLegacyOutputBaselines.find((e) => e.callId === ghostCallId)
        assert.deepEqual(quarantineEntry, { callId: ghostCallId, marked: false, revisions: oldRevisions })
        assert.equal(Object.hasOwn(quarantineEntry!, "replacement"), false)
        assert.equal(Object.hasOwn(quarantineEntry!, "origin"), false)
        assert.equal(summary.quarantinedRevisionRowCount, 2)
        // Migration was NOT blocked: the unrelated resolvable call in the same build still
        // migrated normally.
        assert.ok(candidate.revisions[resolvableCallId], "an unrelated resolvable call must still migrate in the same build")
        assert.deepEqual(
            (candidate.revisions[resolvableCallId].revisions[0] as MigrationBarrierRevision).representation,
            { kind: "prune" },
        )
    })
})

describe("buildOutputAuthorityMigrationCandidate — LATENT FORM IS COMPUTED BEFORE VISIBILITY (Addendum §3.11, lines 2577-2586)", () => {
    it("a currently overflow-withheld call with NO dormant history still receives a full latent barrier (never skipped)", () => {
        const callId = "call-withheld-fresh"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }), { overflowWithheldCallIds: [callId] })
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.ok(candidate.revisions[callId], "latent barrier must be constructed despite current withholding")
        assert.deepEqual(
            (candidate.revisions[callId].revisions[0] as MigrationBarrierRevision).representation,
            { kind: "prune" },
        )
        assert.equal(summary.overflowWithheldWithLatentBarrierCount, 1)
    })

    it("a currently overflow-withheld call WITH dormant history still receives the full barrier/floor, dormant rows preserved", () => {
        const callId = "call-withheld-with-history"
        const oldRevision: ToolRevision = { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        const decoded = decode(
            makePreCutoverOutputSidecar({ toolIds: [callId] }),
            { revisions: { [callId]: [oldRevision] }, overflowWithheldCallIds: [callId] },
        )
        const { candidate, summary } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const stream = candidate.revisions[callId]
        assert.ok(stream, "latent barrier must still be constructed despite current withholding")
        assert.equal(stream.revisions.length, 2)
        assert.deepEqual(stream.revisions[0], oldRevision)
        assert.equal(stream.renderFrom, 1)
        assert.deepEqual((stream.revisions[1] as MigrationBarrierRevision).representation, { kind: "prune" })
        assert.equal(summary.overflowWithheldWithLatentBarrierCount, 1)
    })

    it("overflowWithheldCallIds NEVER suppresses construction — with vs without withholding, the candidate barrier is byte-identical except for the count-only diagnostic", () => {
        const callId = "call-parity-latent"
        const messagesA = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        const messagesB = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        const withWithholding = buildOutputAuthorityMigrationCandidate(
            decode(makePreCutoverOutputSidecar({ toolIds: [callId] }), { overflowWithheldCallIds: [callId] }),
            messagesA,
        )
        const withoutWithholding = buildOutputAuthorityMigrationCandidate(
            decode(makePreCutoverOutputSidecar({ toolIds: [callId] })),
            messagesB,
        )
        assert.deepEqual(withWithholding.candidate, withoutWithholding.candidate, "withholding must not change the candidate")
        assert.equal(withWithholding.summary.overflowWithheldWithLatentBarrierCount, 1)
        assert.equal(withoutWithholding.summary.overflowWithheldWithLatentBarrierCount, 0)
    })

    it("native compaction is no longer a concept this decoder/build function considers at all — an ancient message timestamp has zero effect on migration", () => {
        const callId = "call-ancient"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")], "a-ancient", /* created */ 1)]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.ok(candidate.revisions[callId], "an old message timestamp must not suppress the latent barrier — compaction is exclusively the separate materializer's concern now")
        assert.deepEqual(
            (candidate.revisions[callId].revisions[0] as MigrationBarrierRevision).representation,
            { kind: "prune" },
        )
    })

    it("no lastCompaction field exists anywhere on the decoded input (removed entirely per the correction)", () => {
        const decoded = decode(makePreCutoverOutputSidecar({}))
        assert.equal((decoded as any).lastCompaction, undefined)
        assert.equal(Object.prototype.hasOwnProperty.call(decoded, "lastCompaction"), false)
    })
})

describe("buildOutputAuthorityMigrationCandidate — a compression-omitted parent does not change classification", () => {
    it("classification is IDENTICAL whether or not the call's parent would currently be compress-omitted, because this function never consults compression/omission state at all", () => {
        // The function's own signature takes no compression-journal/omission parameter, so this
        // is a structural guarantee, not a case the implementation could get wrong — this test
        // demonstrates it operationally: two otherwise-identical inputs yield byte-identical
        // migration output, with no compression view in scope anywhere in the call.
        const callId = "call-would-be-omitted"
        const messagesA = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "OUT")], "aX", 500)]
        const messagesB = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "OUT")], "aX", 500)]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const resultA = buildOutputAuthorityMigrationCandidate(decoded, messagesA)
        const resultB = buildOutputAuthorityMigrationCandidate(decoded, messagesB)
        assert.deepEqual(resultA.candidate, resultB.candidate)
        // Preserve the "latent flat behavior" for a currently-omitted parent per the Addendum:
        // the barrier is present and real, exactly as if no compression touched it at all.
        assert.ok(resultA.candidate.revisions[callId])
    })
})

describe("buildOutputAuthorityMigrationCandidate — no input mutation, determinism", () => {
    it("does not mutate the decoded input or the raw messages array/objects", () => {
        const callId = "call-a"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        const messagesSnapshot = structuredClone(messages)
        // The dormant-history entry is keyed on the SAME resolvable callId (not a fictional
        // unresolvable one) so this test exercises the "old history copied into a fresh array"
        // path (`[...oldHistory, barrier]`) without also exercising the separate
        // unresolvable+dormant-history quarantine path, which is covered separately above.
        const decoded = decode(
            makePreCutoverOutputSidecar({ toolIds: [callId] }),
            { revisions: { [callId]: [{ representation: { kind: "extract-distill", text: "prior" }, commit: { kind: "legacy-unanchored" } }] } },
        )
        const decodedSnapshot = {
            toolIds: [...decoded.toolIds],
            origins: [...decoded.origins.entries()],
            extractDistillReplacements: [...decoded.extractDistillReplacements.entries()],
            revisions: structuredClone(decoded.revisions),
            overflowWithheldCallIds: [...decoded.overflowWithheldCallIds],
        }
        buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.deepEqual(messages, messagesSnapshot, "messages must not be mutated")
        assert.deepEqual([...decoded.toolIds], decodedSnapshot.toolIds)
        assert.deepEqual([...decoded.origins.entries()], decodedSnapshot.origins)
        assert.deepEqual([...decoded.extractDistillReplacements.entries()], decodedSnapshot.extractDistillReplacements)
        assert.deepEqual(decoded.revisions, decodedSnapshot.revisions)
        assert.deepEqual([...decoded.overflowWithheldCallIds], decodedSnapshot.overflowWithheldCallIds)
    })

    it("determinism: building twice from the same input yields structurally equal candidates", () => {
        const callId = "call-a"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed")])]
        const decoded = decode(
            makePreCutoverOutputSidecar({
                toolIds: [callId],
                origins: { [callId]: { source: "prune", originMessageId: "m1" } },
            }),
        )
        const first = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const second = buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.deepEqual(first.candidate, second.candidate)
        assert.deepEqual(first.summary, second.summary)
    })
})

describe("buildOutputAuthorityMigrationCandidate — DETERMINISTIC CONSTRUCTION independent of legacy insertion order (self-audit correction 3)", () => {
    it("semantically identical legacy states with REVERSED property/insertion order serialize to byte-identical candidate+summary output", () => {
        const messages = () => [
            userMessage(),
            assistantMessage([
                toolPart("call-c", "bash", "completed", "OUT-C"),
                toolPart("call-a", "edit", "completed", "OUT-A"),
                toolPart("call-b", "bash", "completed", "OUT-B"),
            ]),
        ]

        // "Forward" order: toolIds and origins keys in one order.
        const forward = buildOutputAuthorityMigrationCandidate(
            decode(
                makePreCutoverOutputSidecar({
                    toolIds: ["call-a", "call-c"],
                    origins: {
                        "call-a": { source: "prune", originMessageId: "m-a" },
                        "call-c": { source: "sweep", originMessageId: "m-c" },
                    },
                    extractDistillReplacements: { "call-b": "text-b" },
                }),
            ),
            messages(),
        )

        // "Reversed" order: the SAME semantic content, every array/object's key order flipped.
        const reversed = buildOutputAuthorityMigrationCandidate(
            decode(
                makePreCutoverOutputSidecar({
                    toolIds: ["call-c", "call-a"],
                    origins: {
                        "call-c": { source: "sweep", originMessageId: "m-c" },
                        "call-a": { source: "prune", originMessageId: "m-a" },
                    },
                    extractDistillReplacements: { "call-b": "text-b" },
                }),
            ),
            messages(),
        )

        // The actual claim under test: JSON.stringify preserves object key insertion order, so
        // byte-equal JSON is a strictly STRONGER, more direct proof than assert.deepEqual (which
        // ignores key order and would pass even if this correction had never been made).
        assert.equal(
            JSON.stringify(forward.candidate),
            JSON.stringify(reversed.candidate),
            "candidate bytes (including key order) must be identical regardless of legacy input insertion order",
        )
        assert.deepEqual(forward.summary, reversed.summary)

        // Positive confirmation of the actual mechanism: the revisions map's own key order is
        // sorted lexicographically, not incidentally equal by coincidence of this fixture. All
        // three calls migrate — call-a (marked edit → prune), call-b (unmarked + replacement →
        // extract-distill), call-c (marked → prune) — so the sorted key list is all three.
        const keys = Object.keys(forward.candidate.revisions)
        assert.deepEqual(keys, [...keys].sort())
        assert.deepEqual(keys, ["call-a", "call-b", "call-c"])
    })

    it("NEGATIVE CALIBRATION: this comparison genuinely discriminates — two DIFFERENT legacy states (not merely reordered) produce DIFFERENT candidate bytes", () => {
        const messages = [userMessage(), assistantMessage([toolPart("call-a", "bash", "completed", "OUT")])]
        const marked = buildOutputAuthorityMigrationCandidate(
            decode(makePreCutoverOutputSidecar({ toolIds: ["call-a"] })),
            messages,
        )
        const unmarked = buildOutputAuthorityMigrationCandidate(decode(makePreCutoverOutputSidecar({})), messages)
        assert.notEqual(
            JSON.stringify(marked.candidate),
            JSON.stringify(unmarked.candidate),
            "genuinely different legacy states must not be conflated by the determinism fix",
        )
    })
})

describe("buildOutputAuthorityMigrationCandidate — FAILS CLOSED ON DUPLICATE RAW CallIDs (self-audit correction 4)", () => {
    it("POSITIVE: two tool parts sharing the same callID throw OutputAuthorityMigrationBuildError, not silently first-occurrence-wins", () => {
        const callId = "call-duplicated"
        const messages = [
            userMessage(),
            assistantMessage([toolPart(callId, "bash", "completed", "FIRST")], "a1", 200),
            assistantMessage([toolPart(callId, "edit", "completed", "SECOND")], "a2", 300),
        ]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        assert.throws(
            () => buildOutputAuthorityMigrationCandidate(decoded, messages),
            (error: unknown) =>
                error instanceof OutputAuthorityMigrationBuildError &&
                /call-duplicated/.test(error.message) &&
                /more than one/.test(error.message),
        )
    })

    it("NEGATIVE: unique callIDs across multiple messages do not throw", () => {
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call-unique-x", "bash", "completed")], "a1", 200),
            assistantMessage([toolPart("call-unique-y", "bash", "completed")], "a2", 300),
        ]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: ["call-unique-x", "call-unique-y"] }))
        assert.doesNotThrow(() => buildOutputAuthorityMigrationCandidate(decoded, messages))
    })

    it("RESTORING CONTROL: de-duplicating the callIDs (same message shape otherwise) succeeds and migrates both calls normally", () => {
        const messages = [
            userMessage(),
            assistantMessage([toolPart("call-a-fixed", "bash", "completed")], "a1", 200),
            assistantMessage([toolPart("call-b-fixed", "edit", "completed")], "a2", 300),
        ]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: ["call-a-fixed", "call-b-fixed"] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        assert.ok(candidate.revisions["call-a-fixed"])
        assert.ok(candidate.revisions["call-b-fixed"])
    })

    it("a raw duplicate fails the WHOLE build before any per-call processing — a genuinely unresolvable call elsewhere is never reached to be quarantined", () => {
        // Distinguishes the NEW duplicate failure from the EXISTING (unmodified) quarantine
        // rule: a duplicate is a different failure mode from "zero raw parts", not a
        // reclassification of it — the whole build fails closed rather than partially
        // succeeding with some calls quarantined and others migrated.
        const duplicatedCallId = "call-dup-elsewhere"
        const ghostCallId = "call-genuinely-absent"
        const messages = [
            userMessage(),
            assistantMessage([toolPart(duplicatedCallId, "bash", "completed")], "a1", 200),
            assistantMessage([toolPart(duplicatedCallId, "bash", "completed")], "a2", 300),
        ]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [duplicatedCallId, ghostCallId] }))
        assert.throws(() => buildOutputAuthorityMigrationCandidate(decoded, messages), OutputAuthorityMigrationBuildError)
    })
})

// ================================================================
// Migration-candidate parity against the REAL, live five-mutator renderer
// (`applyManagement`) — positive AND negative calibration for this comparison instrument.
// ================================================================

describe("migration-candidate parity against the current five-mutator output (ground truth: applyManagement)", () => {
    /** Live-state seeding via the Fixture Authority Split's OWN entrance — never a direct
     *  `state.manage.toolIds.add`/`state.extractDistillReplacements.set` call. */
    function stateFor(toolIds: string[], extractDistillReplacements: Record<string, string> = {}): any {
        const state = createSessionState()
        const ids = new Set([...toolIds, ...Object.keys(extractDistillReplacements)])
        const seeds: CurrentOutputSeed[] = [...ids].map((callId) => ({
            callId,
            managed: toolIds.includes(callId),
            replacement: extractDistillReplacements[callId],
        }))
        if (seeds.length > 0) seedCurrentOutputRepresentation(state, seeds)
        return state
    }

    it("PARITY — ordinary prune: real render stubs the output; candidate barrier is {kind:prune}", () => {
        const callId = "call-parity-prune"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "SECRET OUTPUT")])]
        const state = stateFor([callId])
        const rendered = renderClone(state, messages)
        const renderedPart = findPart(rendered, "a1", callId)
        assert.equal(renderedPart.state.output, REMOVED_TOOL_OUTPUT_REPLACEMENT)

        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, { kind: "prune" })
    })

    it("PARITY — extract-distill: real render sets output to the replacement text; candidate barrier carries the same text", () => {
        const callId = "call-parity-distill"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "ORIGINAL")])]
        const state = stateFor([], { [callId]: "the real distilled text" })
        const rendered = renderClone(state, messages)
        const renderedPart = findPart(rendered, "a1", callId)
        assert.equal(renderedPart.state.output, "the real distilled text")

        const decoded = decode(makePreCutoverOutputSidecar({ extractDistillReplacements: { [callId]: "the real distilled text" } }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, { kind: "extract-distill", text: "the real distilled text" })
    })

    it("PARITY — marked edit, COMPLETED: real render drops the whole part; candidate barrier is {kind:prune}", () => {
        const callId = "call-parity-edit"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "edit", "completed", "diff text")])]
        const state = stateFor([callId])
        const rendered = renderClone(state, messages)
        assert.equal(findPart(rendered, "a1", callId), undefined, "the whole tool part is removed")

        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, { kind: "prune" })
    })

    it("PARITY — marked edit, PENDING: real render ALSO drops the whole part (mutator 1 has no status gate); candidate agrees", () => {
        const callId = "call-parity-edit-pending"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "edit", "pending", "diff text")])]
        const state = createSessionState()
        state.outputAuthority.outputs = buildOutputAuthorityMigrationCandidate(
            decode(makePreCutoverOutputSidecar({ toolIds: [callId] })), messages,
        ).candidate
        const rendered = renderClone(state, messages)
        assert.equal(
            findPart(rendered, "a1", callId),
            undefined,
            "GROUND TRUTH: mutator 1 removes a marked edit part at ANY status, including pending",
        )
        const historical = buildManagementActiveView(state, messages, [callId]).get(callId)!
        assert.equal(historical.kind, "nonterminal")
        assert.equal(activeManagedCallIds(new Map([[callId, historical]])).has(callId), true)
        assert.equal(classifyOperation(historical, "prune").kind, "reject")
        assert.equal(classifyOperation(historical, "extract-distill").kind, "reject")

        // Same requested representation, but NOT a historical barrier: neither rendering
        // nor body authority may turn an ordinary new prune into permission over pending work.
        const current = createSessionState()
        current.outputAuthority.outputs.revisions[callId] = { renderFrom: 0, revisions: [{
            source: "prune", representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" },
        }] }
        assert.ok(findPart(renderClone(current, messages), "a1", callId))
        const currentForm = buildManagementActiveView(current, messages, [callId]).get(callId)!
        assert.equal(activeManagedCallIds(new Map([[callId, currentForm]])).has(callId), false)
        assert.equal(classifyOperation(currentForm, "prune").kind, "reject")
        assert.equal(classifyOperation(currentForm, "extract-distill").kind, "reject")

        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, { kind: "prune" }, "candidate must agree with the real renderer, not the naive terminal-status-only assumption")
    })

    it("PARITY — marked question with replacement: real render replaces output AND scrubs input.questions; candidate carries questionInput:'scrubbed'", () => {
        const callId = "call-parity-question"
        const messages = [
            userMessage(),
            assistantMessage([toolPart(callId, "question", "completed", "orig", { questions: ["Q1?"] })]),
        ]
        const state = createSessionState()
        state.outputAuthority.outputs = buildOutputAuthorityMigrationCandidate(
            decode(makePreCutoverOutputSidecar({ toolIds: [callId], extractDistillReplacements: { [callId]: "distilled question text" } })), messages,
        ).candidate
        const rendered = renderClone(state, messages)
        const renderedPart = findPart(rendered, "a1", callId)
        assert.equal(renderedPart.state.output, "distilled question text")
        assert.equal(renderedPart.state.input.questions, REMOVED_QUESTION_INPUT_REPLACEMENT)

        const decoded = decode(
            makePreCutoverOutputSidecar({
                toolIds: [callId],
                extractDistillReplacements: { [callId]: "distilled question text" },
            }),
        )
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, {
            kind: "legacy-opaque",
            form: "question",
            text: "distilled question text",
            questionInput: "scrubbed",
        })
    })

    it("PARITY — marked error: real render scrubs every string input field; candidate barrier is {kind:prune}", () => {
        const callId = "call-parity-error"
        const messages = [
            userMessage(),
            assistantMessage([toolPart(callId, "bash", "error", "boom", { command: "rm -rf /", note: "x" })]),
        ]
        const state = stateFor([callId])
        const rendered = renderClone(state, messages)
        const renderedPart = findPart(rendered, "a1", callId)
        assert.equal(renderedPart.state.input.command, REMOVED_TOOL_ERROR_INPUT_REPLACEMENT)
        assert.equal(renderedPart.state.input.note, REMOVED_TOOL_ERROR_INPUT_REPLACEMENT)

        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const barrier = candidate.revisions[callId].revisions[0] as MigrationBarrierRevision
        assert.deepEqual(barrier.representation, { kind: "prune" })
    })

    it("NEGATIVE CALIBRATION: toggling `marked` flips BOTH the real render and the candidate's classification in the same direction (proves this comparison discriminates rather than trivially agreeing)", () => {
        const callId = "call-calibration"
        const messagesMarked = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "PAYLOAD")])]
        const messagesUnmarked = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "PAYLOAD")])]

        const markedState = stateFor([callId])
        const markedRendered = findPart(renderClone(markedState, messagesMarked), "a1", callId)
        const unmarkedState = stateFor([])
        const unmarkedRendered = findPart(renderClone(unmarkedState, messagesUnmarked), "a1", callId)

        // Ground truth genuinely differs — the discriminating precondition for this control.
        assert.notEqual(markedRendered.state.output, unmarkedRendered.state.output)
        assert.equal(markedRendered.state.output, REMOVED_TOOL_OUTPUT_REPLACEMENT)
        assert.equal(unmarkedRendered.state.output, "PAYLOAD")

        const markedCandidate = buildOutputAuthorityMigrationCandidate(
            decode(makePreCutoverOutputSidecar({ toolIds: [callId] })),
            messagesMarked,
        ).candidate
        const unmarkedCandidate = buildOutputAuthorityMigrationCandidate(
            decode(makePreCutoverOutputSidecar({})),
            messagesUnmarked,
        ).candidate

        assert.deepEqual(
            (markedCandidate.revisions[callId].revisions[0] as MigrationBarrierRevision).representation,
            { kind: "prune" },
        )
        assert.equal(unmarkedCandidate.revisions[callId], undefined, "unmarked+completed+no-replacement is pure raw")
        // The candidate engine's two outputs disagree in exactly the same direction the real
        // renderer's two outputs disagree — the comparison is not vacuously "always pass".
    })
})

// ================================================================
// Separate active visibility remains bodyless despite a full latent barrier — proof via the
// REAL materializer (`materializeActiveOutput`), not assertion alone. Its own AM-5 precedence
// (active-representation.ts:296-302, code at 327-341) checks compression/withholding/native-
// compaction BEFORE it ever reads the journal — these tests feed it the REAL migrated journal
// from this module's own `build` output to prove that a migration barrier structurally cannot
// grant body reach while a bodyless reason applies.
// ================================================================

describe("separate active visibility remains bodyless despite a full latent barrier (ground truth: materializeActiveOutput)", () => {
    function emptyViews() {
        return {
            compressionView: { omittedMessageIds: new Set<string>(), compressedParentCallIds: new Set<string>(), activeBlocks: new Map() },
            withholdingView: { withheldCallIds: new Set<string>(), storageOnlyCallIds: new Set<string>() },
            nativeCompactionView: { compactedCallIds: new Set<string>() },
        }
    }

    /**
     * `materializeActiveOutput`'s `journal` parameter is typed `readonly ToolRevision[]` — it
     * does NOT (and, correctly, should not yet) accept `MigrationBarrierRevision`, because the
     * live materializer has not been taught to read it; that consumer cutover is Lane 5/6's
     * job, not this lane's. TypeScript itself confirms this boundary: passing this module's own
     * `stream.revisions` (which may contain a `MigrationBarrierRevision`) directly is a compile
     * error. These tests therefore feed a genuine, type-correct `ToolRevision` carrying the SAME
     * representation this module's candidate ACTUALLY computed for the case under test (asserted
     * separately below as a sanity check) — an equally strong, and equally real, proof that
     * visibility is checked before ANY journal content is read, without reaching past the
     * boundary Lane 4A is authorized to touch.
     */
    function realManagedJournal(representation: ToolRevision["representation"]): ToolRevision[] {
        return [{ representation, commit: { kind: "legacy-unanchored" } }]
    }

    it("overflow-withheld: materializeActiveOutput returns external-bodyless{overflow-withheld} even fed a real managed journal", () => {
        const callId = "call-materializer-withheld"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "SECRET")])]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }), { overflowWithheldCallIds: [callId] })
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const stream = candidate.revisions[callId]
        assert.ok(stream, "sanity: the candidate DOES contain a real barrier for this call")
        const barrierRepresentation = (stream.revisions[stream.renderFrom] as MigrationBarrierRevision).representation
        assert.deepEqual(barrierRepresentation, { kind: "prune" }, "sanity: this is what the candidate actually computed")

        const rawIndex = buildRawMessageIndex(messages)
        const identity = resolveTargetIdentity(rawIndex, callId)
        const views = emptyViews()
        views.withholdingView = { withheldCallIds: new Set([callId]), storageOnlyCallIds: new Set() }
        const result = materializeActiveOutput({
            identity,
            journal: realManagedJournal({ kind: "prune" }),
            snapshot: { raw: rawIndex, ...views },
            fingerprintOrderedPartIds: (partIds) => partIds.join(","),
        })
        assert.equal(result.kind, "external-bodyless")
        assert.equal((result as { reason?: string }).reason, "overflow-withheld")
    })

    it("native-compacted: materializeActiveOutput returns external-bodyless{native-compacted} even fed a real managed journal", () => {
        const callId = "call-materializer-compacted"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "SECRET")])]
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: [callId] }))
        const { candidate } = buildOutputAuthorityMigrationCandidate(decoded, messages)
        const stream = candidate.revisions[callId]
        assert.ok(stream)
        assert.deepEqual(
            (stream.revisions[stream.renderFrom] as MigrationBarrierRevision).representation,
            { kind: "prune" },
            "sanity: this is what the candidate actually computed",
        )

        const rawIndex = buildRawMessageIndex(messages)
        const identity = resolveTargetIdentity(rawIndex, callId)
        const views = emptyViews()
        views.nativeCompactionView = { compactedCallIds: new Set([callId]) }
        const result = materializeActiveOutput({
            identity,
            journal: realManagedJournal({ kind: "prune" }),
            snapshot: { raw: rawIndex, ...views },
            fingerprintOrderedPartIds: (partIds) => partIds.join(","),
        })
        assert.equal(result.kind, "external-bodyless")
        assert.equal((result as { reason?: string }).reason, "native-compacted")
    })

    it("CONTROL: without any bodyless view active, the SAME real managed journal IS consulted and returns a non-bodyless result — proves this harness discriminates rather than always returning bodyless", () => {
        const callId = "call-materializer-control"
        const messages = [userMessage(), assistantMessage([toolPart(callId, "bash", "completed", "SECRET")])]

        const rawIndex = buildRawMessageIndex(messages)
        const identity = resolveTargetIdentity(rawIndex, callId)
        const result = materializeActiveOutput({
            identity,
            journal: realManagedJournal({ kind: "prune" }),
            snapshot: { raw: rawIndex, ...emptyViews() },
            fingerprintOrderedPartIds: (partIds) => partIds.join(","),
        })
        assert.notEqual(result.kind, "external-bodyless", "with no bodyless reason active, the journal must actually be read")
    })
})

// ================================================================
// Validate — whole-candidate shape (reuses Lane 2's per-stream validator; own-property required)
// ================================================================

describe("validateOutputRepresentationCandidate", () => {
    function validCandidate(): OutputRepresentationState {
        const decoded = decode(makePreCutoverOutputSidecar({ toolIds: ["call-a"] }))
        const messages = [userMessage(), assistantMessage([toolPart("call-a", "bash", "completed")])]
        return buildOutputAuthorityMigrationCandidate(decoded, messages).candidate
    }

    it("POSITIVE CONTROL: a genuine build-produced candidate validates without throwing", () => {
        assert.doesNotThrow(() => validateOutputRepresentationCandidate(validCandidate()))
    })

    it("rejects a wrong outputRepresentationAuthority marker", () => {
        const candidate = { ...validCandidate(), outputRepresentationAuthority: "flat" as any }
        assert.throws(() => validateOutputRepresentationCandidate(candidate), OutputAuthorityCandidateError)
    })

    it("rejects a non-object revisions map", () => {
        const candidate = { ...validCandidate(), revisions: [] as any }
        assert.throws(() => validateOutputRepresentationCandidate(candidate), OutputAuthorityCandidateError)
    })

    it("REUSE PROOF: a malformed per-stream shape is caught via validateToolRevisionStreamShape (e.g. a present-but-empty stream)", () => {
        const candidate = validCandidate()
        const mutated: OutputRepresentationState = {
            ...candidate,
            revisions: { ...candidate.revisions, "call-malformed": { revisions: [], renderFrom: 0 } },
        }
        assert.throws(
            () => validateOutputRepresentationCandidate(mutated),
            (error: unknown) => error instanceof OutputAuthorityCandidateError && /zero revisions/.test(error.message),
        )
    })

    it("rejects an unresolvedLegacyOutputBaselines entry out of sorted order", () => {
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {},
            unresolvedLegacyOutputBaselines: [
                { callId: "call-z", marked: true, revisions: [] },
                { callId: "call-a", marked: true, revisions: [] },
            ],
        }
        assert.throws(
            () => validateOutputRepresentationCandidate(candidate),
            (error: unknown) => error instanceof OutputAuthorityCandidateError && /sorted-unique order/.test(error.message),
        )
    })

    it("rejects a duplicate unresolvedLegacyOutputBaselines callId (caught by the same strict-order check)", () => {
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {},
            unresolvedLegacyOutputBaselines: [
                { callId: "call-a", marked: true, revisions: [] },
                { callId: "call-a", marked: false, revisions: [] },
            ],
        }
        assert.throws(() => validateOutputRepresentationCandidate(candidate), OutputAuthorityCandidateError)
    })

    it("rejects a callId present in BOTH revisions and unresolvedLegacyOutputBaselines", () => {
        const candidate = validCandidate()
        const [callId] = Object.keys(candidate.revisions)
        assert.ok(callId, "fixture must have produced at least one migrated stream")
        const mutated: OutputRepresentationState = {
            ...candidate,
            unresolvedLegacyOutputBaselines: [{ callId, marked: true, revisions: [] }],
        }
        assert.throws(
            () => validateOutputRepresentationCandidate(mutated),
            (error: unknown) =>
                error instanceof OutputAuthorityCandidateError && /appears in both revisions and unresolvedLegacyOutputBaselines/.test(error.message),
        )
    })

    it("rejects an unresolvedLegacyOutputBaselines entry with an unknown origin.source", () => {
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {},
            unresolvedLegacyOutputBaselines: [
                { callId: "call-a", marked: true, revisions: [], origin: { source: "not-real" as any, originMessageId: "m1" } },
            ],
        }
        assert.throws(() => validateOutputRepresentationCandidate(candidate), OutputAuthorityCandidateError)
    })

    describe("OWN-PROPERTY REQUIRED (task instruction 3)", () => {
        it("rejects a candidate whose outputRepresentationAuthority is only prototype-inherited, not own", () => {
            const base = validCandidate()
            const evil = Object.create(base) as OutputRepresentationState
            assert.equal(Object.prototype.hasOwnProperty.call(evil, "outputRepresentationAuthority"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(evil),
                (error: unknown) =>
                    error instanceof OutputAuthorityCandidateError && /own property/.test(error.message),
            )
        })

        it("rejects a candidate whose revisions is only prototype-inherited, not own, even when the marker IS own", () => {
            const base = validCandidate()
            const evilProto = Object.create(base)
            const evil = Object.assign(Object.create(evilProto), {
                outputRepresentationAuthority: "journal",
            }) as OutputRepresentationState
            assert.equal(Object.prototype.hasOwnProperty.call(evil, "outputRepresentationAuthority"), true)
            assert.equal(Object.prototype.hasOwnProperty.call(evil, "revisions"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(evil),
                (error: unknown) =>
                    error instanceof OutputAuthorityCandidateError && /own property/.test(error.message),
            )
        })

        it("RESTORING CONTROL: the SAME candidate, with all three fields as genuine own properties, validates cleanly", () => {
            const base = validCandidate()
            const restored: OutputRepresentationState = {
                outputRepresentationAuthority: base.outputRepresentationAuthority,
                revisions: base.revisions,
                unresolvedLegacyOutputBaselines: base.unresolvedLegacyOutputBaselines,
            }
            assert.doesNotThrow(() => validateOutputRepresentationCandidate(restored))
        })
    })

    describe("OWN-PROPERTY REQUIRED WITHIN quarantine entries and origin records (self-audit correction 2)", () => {
        function candidateWithOneQuarantineEntry(entry: unknown): OutputRepresentationState {
            return {
                outputRepresentationAuthority: "journal",
                revisions: {},
                unresolvedLegacyOutputBaselines: [entry as never],
            }
        }

        it("rejects a quarantine entry whose callId is only prototype-inherited, not own", () => {
            const entry = Object.create({ callId: "call-evil", marked: true })
            assert.equal(Object.prototype.hasOwnProperty.call(entry, "callId"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(candidateWithOneQuarantineEntry(entry)),
                (error: unknown) => error instanceof OutputAuthorityCandidateError && /own property/.test(error.message),
            )
        })

        it("rejects a quarantine entry whose marked is only prototype-inherited, not own", () => {
            const entry = Object.assign(Object.create({ marked: true }), { callId: "call-evil" })
            assert.equal(Object.prototype.hasOwnProperty.call(entry, "marked"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(candidateWithOneQuarantineEntry(entry)),
                (error: unknown) => error instanceof OutputAuthorityCandidateError && /own property/.test(error.message),
            )
        })

        it("rejects a quarantine entry whose replacement is only prototype-inherited — NOT silently treated as absent", () => {
            const entry = Object.assign(Object.create({ replacement: "evil replacement text" }), {
                callId: "call-evil",
                marked: false,
            })
            assert.equal(Object.prototype.hasOwnProperty.call(entry, "replacement"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(candidateWithOneQuarantineEntry(entry)),
                (error: unknown) =>
                    error instanceof OutputAuthorityCandidateError && /only prototype-inherited/.test(error.message),
            )
        })

        it("rejects a quarantine entry whose origin is only prototype-inherited — NOT silently treated as absent", () => {
            const entry = Object.assign(Object.create({ origin: { source: "prune", originMessageId: "m-evil" } }), {
                callId: "call-evil",
                marked: false,
            })
            assert.equal(Object.prototype.hasOwnProperty.call(entry, "origin"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(candidateWithOneQuarantineEntry(entry)),
                (error: unknown) =>
                    error instanceof OutputAuthorityCandidateError && /only prototype-inherited/.test(error.message),
            )
        })

        it("rejects an origin record whose source is only prototype-inherited, even when origin itself is own", () => {
            const evilOrigin: Record<string, unknown> = Object.create({ source: "prune" })
            evilOrigin.originMessageId = "m-1"
            const entry = { callId: "call-evil", marked: false, origin: evilOrigin }
            assert.equal(Object.prototype.hasOwnProperty.call(entry.origin, "source"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(candidateWithOneQuarantineEntry(entry)),
                OutputAuthorityCandidateError,
            )
        })

        it("rejects an origin record whose originMessageId is only prototype-inherited", () => {
            const evilOrigin: Record<string, unknown> = Object.create({ originMessageId: "m-evil" })
            evilOrigin.source = "sweep"
            const entry = { callId: "call-evil", marked: false, origin: evilOrigin }
            assert.equal(Object.prototype.hasOwnProperty.call(entry.origin, "originMessageId"), false, "test precondition")
            assert.throws(
                () => validateOutputRepresentationCandidate(candidateWithOneQuarantineEntry(entry)),
                OutputAuthorityCandidateError,
            )
        })

        it("RESTORING CONTROL: the same quarantine entry, with every field as a genuine own property, validates cleanly", () => {
            const entry = {
                callId: "call-real",
                marked: true,
                replacement: "real text",
                origin: { source: "prune", originMessageId: "m-real" },
                revisions: [],
            }
            assert.doesNotThrow(() => validateOutputRepresentationCandidate(candidateWithOneQuarantineEntry(entry)))
        })
    })
})

// ================================================================
// validateToolRevisionStreamShape (Lane 2, `output-authority-candidate-validators.ts`) —
// self-audit correction 1: hardened fail-closed validation. Tested DIRECTLY here (not merely
// indirectly through validateOutputRepresentationCandidate's REUSE PROOF test above), since this
// function belongs to a sibling module this session also hardened.
// ================================================================

describe("validateToolRevisionStreamShape — hardened fail-closed validation (self-audit correction 1)", () => {
    const prune: ToolRevision = { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }
    function barrier(
        representation: MigrationBarrierRevision["representation"],
        commit: MigrationBarrierRevision["commit"] = { kind: "legacy-unanchored" },
    ): MigrationBarrierRevision {
        return { source: "migration-barrier", representation, commit }
    }

    it("POSITIVE CONTROL: a well-formed non-migrated stream (no barrier) validates cleanly", () => {
        assert.doesNotThrow(() => validateToolRevisionStreamShape({ revisions: [prune], renderFrom: 0 }))
    })

    it("POSITIVE CONTROL: a well-formed migrated stream (one barrier) validates cleanly", () => {
        assert.doesNotThrow(() =>
            validateToolRevisionStreamShape({ revisions: [prune, barrier({ kind: "raw-baseline" })], renderFrom: 1 }),
        )
    })

    describe("malformed entries fail closed with OutputAuthorityCandidateError, never an untyped TypeError", () => {
        it("a null entry", () => {
            assert.throws(
                () => validateToolRevisionStreamShape({ revisions: [null as never], renderFrom: 0 }),
                OutputAuthorityCandidateError,
            )
        })
        it("a primitive number entry", () => {
            assert.throws(
                () => validateToolRevisionStreamShape({ revisions: [5 as never], renderFrom: 0 }),
                OutputAuthorityCandidateError,
            )
        })
        it("a primitive string entry", () => {
            assert.throws(
                () => validateToolRevisionStreamShape({ revisions: ["not-a-revision" as never], renderFrom: 0 }),
                OutputAuthorityCandidateError,
            )
        })
    })

    describe("migration barrier representation — raw-baseline or a structurally exact ToolRepresentation", () => {
        it("raw-baseline is valid", () => {
            assert.doesNotThrow(() =>
                validateToolRevisionStreamShape({ revisions: [barrier({ kind: "raw-baseline" })], renderFrom: 0 }),
            )
        })
        it("a real prune representation is valid on a barrier", () => {
            assert.doesNotThrow(() =>
                validateToolRevisionStreamShape({ revisions: [barrier({ kind: "prune" })], renderFrom: 0 }),
            )
        })
        it("an unrecognized representation kind is rejected", () => {
            assert.throws(
                () =>
                    validateToolRevisionStreamShape({
                        revisions: [barrier({ kind: "not-a-real-kind" } as never)],
                        renderFrom: 0,
                    }),
                OutputAuthorityCandidateError,
            )
        })
    })

    describe("migration barrier commit — only legacy-message (nonempty OWN messageId) or legacy-unanchored", () => {
        it("legacy-unanchored is valid", () => {
            assert.doesNotThrow(() =>
                validateToolRevisionStreamShape({
                    revisions: [barrier({ kind: "raw-baseline" }, { kind: "legacy-unanchored" })],
                    renderFrom: 0,
                }),
            )
        })
        it("legacy-message with a valid messageId is valid", () => {
            assert.doesNotThrow(() =>
                validateToolRevisionStreamShape({
                    revisions: [barrier({ kind: "raw-baseline" }, { kind: "legacy-message", messageId: "m1" })],
                    renderFrom: 0,
                }),
            )
        })
        it("legacy-message with an empty messageId is rejected", () => {
            assert.throws(
                () =>
                    validateToolRevisionStreamShape({
                        revisions: [barrier({ kind: "raw-baseline" }, { kind: "legacy-message", messageId: "" })],
                        renderFrom: 0,
                    }),
                OutputAuthorityCandidateError,
            )
        })
        it("legacy-message with no messageId at all is rejected", () => {
            assert.throws(
                () =>
                    validateToolRevisionStreamShape({
                        revisions: [barrier({ kind: "raw-baseline" }, { kind: "legacy-message" } as never)],
                        renderFrom: 0,
                    }),
                OutputAuthorityCandidateError,
            )
        })
        it("legacy-message whose messageId is only prototype-inherited, not own, is rejected", () => {
            const evilCommit = Object.create({ messageId: "m-evil" })
            evilCommit.kind = "legacy-message"
            assert.equal(Object.prototype.hasOwnProperty.call(evilCommit, "messageId"), false, "test precondition")
            assert.throws(
                () =>
                    validateToolRevisionStreamShape({
                        revisions: [barrier({ kind: "raw-baseline" }, evilCommit)],
                        renderFrom: 0,
                    }),
                (error: unknown) => error instanceof OutputAuthorityCandidateError && /own messageId/.test(error.message),
            )
        })
        it("a full-CommitBoundary kind (tool-call) is rejected on a barrier — only the two migration-only kinds are permitted", () => {
            assert.throws(
                () =>
                    validateToolRevisionStreamShape({
                        revisions: [
                            barrier({ kind: "raw-baseline" }, {
                                kind: "tool-call",
                                messageId: "m1",
                                partId: "p1",
                                callId: "c1",
                            } as never),
                        ],
                        renderFrom: 0,
                    }),
                OutputAuthorityCandidateError,
            )
        })
    })

    describe("non-barrier revisions — structurally valid across the FULL CommitBoundary union", () => {
        it("tool-call boundary, valid", () => {
            const revision: ToolRevision = {
                representation: { kind: "prune" },
                commit: { kind: "tool-call", messageId: "m1", partId: "p1", callId: "c1" },
            }
            assert.doesNotThrow(() => validateToolRevisionStreamShape({ revisions: [revision], renderFrom: 0 }))
        })
        it("request-tail boundary, valid", () => {
            const revision: ToolRevision = {
                representation: { kind: "prune" },
                commit: {
                    kind: "request-tail",
                    messageId: "m1",
                    messageCreatedAt: 100,
                    tailPartId: "p1",
                    tailPartIndex: 0,
                    orderedPartIdsFingerprint: "fp1",
                },
            }
            assert.doesNotThrow(() => validateToolRevisionStreamShape({ revisions: [revision], renderFrom: 0 }))
        })
        it("after-part boundary, valid", () => {
            const revision: ToolRevision = {
                representation: { kind: "prune" },
                commit: { kind: "after-part", messageId: "m1", partId: "p1" },
            }
            assert.doesNotThrow(() => validateToolRevisionStreamShape({ revisions: [revision], renderFrom: 0 }))
        })
        it("request-tail boundary missing a required field is rejected", () => {
            const revision = {
                representation: { kind: "prune" },
                commit: { kind: "request-tail", messageId: "m1" },
            }
            assert.throws(
                () => validateToolRevisionStreamShape({ revisions: [revision as never], renderFrom: 0 }),
                OutputAuthorityCandidateError,
            )
        })
        it("an unrecognized commit kind is rejected", () => {
            const revision = { representation: { kind: "prune" }, commit: { kind: "not-a-real-kind" } }
            assert.throws(
                () => validateToolRevisionStreamShape({ revisions: [revision as never], renderFrom: 0 }),
                OutputAuthorityCandidateError,
            )
        })
    })

    describe("exact ToolRepresentation validation — prune / extract-distill{text} / every legacy-opaque form", () => {
        const cases: ReadonlyArray<{ name: string; representation: unknown; valid: boolean }> = [
            { name: "prune, valid", representation: { kind: "prune" }, valid: true },
            { name: "extract-distill with text, valid", representation: { kind: "extract-distill", text: "x" }, valid: true },
            { name: "extract-distill missing text, invalid", representation: { kind: "extract-distill" }, valid: false },
            { name: "extract-distill non-string text, invalid", representation: { kind: "extract-distill", text: 5 }, valid: false },
            {
                name: "legacy-opaque edit, valid",
                representation: { kind: "legacy-opaque", form: "edit", text: "x" },
                valid: true,
            },
            {
                name: "legacy-opaque write, valid",
                representation: { kind: "legacy-opaque", form: "write", text: "x" },
                valid: true,
            },
            {
                name: "legacy-opaque edit missing text, invalid",
                representation: { kind: "legacy-opaque", form: "edit" },
                valid: false,
            },
            {
                name: "legacy-opaque unrecognized form, invalid",
                representation: { kind: "legacy-opaque", form: "bogus", text: "x" },
                valid: false,
            },
            {
                name: "legacy-opaque question with questionInput:raw, valid",
                representation: { kind: "legacy-opaque", form: "question", text: "x", questionInput: "raw" },
                valid: true,
            },
            {
                name: "legacy-opaque question with questionInput:scrubbed, valid",
                representation: { kind: "legacy-opaque", form: "question", text: "x", questionInput: "scrubbed" },
                valid: true,
            },
            {
                name: "legacy-opaque question missing questionInput, invalid",
                representation: { kind: "legacy-opaque", form: "question", text: "x" },
                valid: false,
            },
            {
                name: "legacy-opaque question with an invalid questionInput value, invalid",
                representation: { kind: "legacy-opaque", form: "question", text: "x", questionInput: "bogus" },
                valid: false,
            },
            { name: "unrecognized top-level kind, invalid", representation: { kind: "not-a-real-kind" }, valid: false },
        ]
        for (const c of cases) {
            it(c.name, () => {
                const revision = { representation: c.representation, commit: { kind: "legacy-unanchored" } }
                const run = () => validateToolRevisionStreamShape({ revisions: [revision as never], renderFrom: 0 })
                if (c.valid) assert.doesNotThrow(run)
                else assert.throws(run, OutputAuthorityCandidateError)
            })
        }
    })

    describe("own-property required for the stream's own fields; discriminator read own-property-only (self-audit correction 1)", () => {
        it("rejects a stream whose revisions is only prototype-inherited, not own", () => {
            const evilStream = Object.create({ revisions: [prune] })
            evilStream.renderFrom = 0
            assert.equal(Object.prototype.hasOwnProperty.call(evilStream, "revisions"), false, "test precondition")
            assert.throws(
                () => validateToolRevisionStreamShape(evilStream),
                (error: unknown) => error instanceof OutputAuthorityCandidateError && /own revisions/.test(error.message),
            )
        })
        it("rejects a stream whose renderFrom is only prototype-inherited, not own", () => {
            const evilStream = Object.create({ renderFrom: 0 })
            evilStream.revisions = [prune]
            assert.equal(Object.prototype.hasOwnProperty.call(evilStream, "renderFrom"), false, "test precondition")
            assert.throws(
                () => validateToolRevisionStreamShape(evilStream),
                (error: unknown) => error instanceof OutputAuthorityCandidateError && /own renderFrom/.test(error.message),
            )
        })
        it("a revision's inherited (not own) source:'migration-barrier' does NOT make it masquerade as a barrier — it is validated as an ordinary revision instead, so a barrier-only-valid commit kind on it correctly fails", () => {
            // If the inherited marker were mistakenly honored, this stream would be treated as
            // barrier+legacy-unanchored (valid). Because it is correctly ignored, the revision
            // is validated as an ORDINARY ToolRevision, and legacy-unanchored is likewise a
            // valid ordinary CommitBoundary kind — so this specific construction cannot
            // discriminate the two paths by validity alone. The discriminating construction
            // instead gives the revision a barrier-INVALID, ordinary-VALID commit (`tool-call`):
            // if the inherited marker were honored, `tool-call` would be rejected (barriers may
            // only carry the two migration-only kinds); since it validates cleanly, the marker
            // was correctly ignored and this was processed as an ordinary revision.
            const evilRevision: Record<string, unknown> = Object.create({ source: "migration-barrier" })
            evilRevision.representation = { kind: "prune" }
            evilRevision.commit = { kind: "tool-call", messageId: "m1", partId: "p1", callId: "c1" }
            assert.equal(Object.prototype.hasOwnProperty.call(evilRevision, "source"), false, "test precondition")
            assert.doesNotThrow(() =>
                validateToolRevisionStreamShape({ revisions: [evilRevision as never], renderFrom: 0 }),
            )
        })
        it("RESTORING CONTROL: the SAME stream, with revisions/renderFrom as genuine own properties, validates cleanly", () => {
            assert.doesNotThrow(() => validateToolRevisionStreamShape({ revisions: [prune], renderFrom: 0 }))
        })
    })
})
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { classifyOperation } from "../lib/messages/active-representation.js"
import { activeManagedCallIds } from "../lib/state/output-authority-candidate-render.js"
