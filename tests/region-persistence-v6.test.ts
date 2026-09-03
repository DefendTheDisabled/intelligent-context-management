import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs/promises"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { tmpdir } from "os"

/**
 * CP-040 §5.2/§5.4/§5.5 (lane B4) — the v6 durable region graph.
 *
 * SCOPE. The graph's write/read/validate/fork behaviour, and the version cascade the bump
 * finally makes testable. Journal fixtures below are constructed DIRECTLY — which isolates
 * decode, validation and fork from the authoring path, so a failure here names the persistence
 * layer rather than the compiler.
 *
 * TWO CLAIMS CORRECTED 2026-08-27 (wave-end audit, S-4); both described a mid-lane build and
 * read as current.
 *
 *   1. This said authoring is impossible — "`compileQueue` still refuses to draft one, and its
 *      deletion condition is B4 AND B5". Both conditions were met: B4 landed the v6 graph and
 *      **B5c** opened the arm, so a region revision CAN now be authored end to end. Direct
 *      construction here is a scoping choice, no longer a necessity.
 *
 *   2. This said "STORAGE_BASE is computed at module-eval from XDG_DATA_HOME". It is not, and
 *      the difference is a correctness property of the suite rather than a detail: persistence
 *      now resolves its storage base PER CALL, precisely so that ES import hoisting cannot
 *      freeze the path before a test's `before()` hook sets `XDG_DATA_HOME` — the hazard that
 *      wrote real files into the operator's deployed corpus. Isolation is established by the
 *      runner preload (`tests/xdg-isolate.mjs`, wired into `npm test`); the dynamic imports in
 *      `before` are defense in depth, not the mechanism.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const TEST_XDG = join(tmpdir(), `icm-regionv6-${process.pid}-${Date.now()}`)
const ICM_DIR = join(TEST_XDG, "opencode", "storage", "plugin", "icm")

let createSessionState: any
let restoreFromPersistence: any
let snapshotPersistedSessionState: any
let validatePersistedV4: any
let PersistedStateError: any
let remapForkedState: any
let asyncRegionKey: any
let classifyAsyncCallbacks: any
let reconcileRestoredRegionEvidence: any
let PERSISTED_VERSION: number
let RESET_SEMANTICS_VERSION: number
let REGION_STATE_VERSION: number
let V4_CONVERSION_VERSION: number

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

before(async () => {
    process.env.XDG_DATA_HOME = TEST_XDG
    await fs.mkdir(ICM_DIR, { recursive: true })
    ;({ snapshotPersistedSessionState, PERSISTED_VERSION, RESET_SEMANTICS_VERSION } = await import(
        "../lib/state/persistence.js"
    ))
    ;({ createSessionState, restoreFromPersistence } = await import("../lib/state/state.js"))
    ;({ validatePersistedV4, PersistedStateError, REGION_STATE_VERSION, V4_CONVERSION_VERSION } =
        await import("../lib/state/migration.js"))
    ;({ remapForkedState } = await import("../lib/fork.js"))
    ;({ asyncRegionKey, classifyAsyncCallbacks, reconcileRestoredRegionEvidence } = await import(
        "../lib/messages/async-task-return.js"
    ))
})

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------------------------
// Fixtures. The callback bytes are REAL CAPTURED ENVELOPES, not a template retyped here — the
// same corpus lane B2's classifier was built from.
// ---------------------------------------------------------------------------------------------

const FIXTURE = JSON.parse(readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"))
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_regionv6parent"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing - regenerate the capture`)
    return found.text
}

let seq = 0
const nextId = (prefix: string) => `${prefix}${String(++seq).padStart(20, "0")}`

const taskStartMessage = (callId: string, sessionID = PARENT): any => ({
    info: { id: nextId("msg_start"), role: "assistant", sessionID, time: { created: 1_756_000_050_000 } },
    parts: [
        { id: nextId("prt_"), type: "step-start" },
        {
            id: nextId("prt_"),
            type: "tool",
            tool: "task",
            callID: callId,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT },
                output: bytes("running.started"),
            },
        },
    ],
})

const callbackMessage = (messageId: string, partId: string, sessionID = PARENT): any => ({
    info: { id: messageId, role: "user", sessionID, time: { created: 1_756_000_100_000 } },
    parts: [{ id: partId, type: "text", synthetic: true, text: bytes("completed.plain") }],
})

/** The evidence a classified callback yields, taken FROM the classifier rather than retyped. */
function evidenceFromClassifier(messages: any[], messageId: string, partId: string): any {
    const outcome = classifyAsyncCallbacks(messages).get(messageId)
    assert.equal(outcome?.kind, "classified", "fixture did not classify - the test would prove nothing")
    const target = {
        kind: "async-task-return-region" as const,
        parentMessageId: messageId,
        partId,
        region: outcome.value.regionTag,
    }
    return {
        key: asyncRegionKey(target),
        // `""` BECAUSE THAT IS WHAT THE WRITER EMITS — not a placeholder, and not a detail.
        // `resolveAsyncRegion`'s `sourceDescription` input is optional and neither current
        // production caller supplies it (`target-classification.ts`, `bind.ts`), so records those
        // paths author default to the empty string. Restore/fork paths may preserve a persisted
        // non-empty description, which remains valid because the schema requires a string rather
        // than emptiness. This field was previously retyped here as `"run the analysis"` — a value
        // no current producer supplies — while the witness beside it was correctly taken FROM the
        // classifier. That one retyped field is what let a non-empty requirement ship in
        // `validateRegionGraphShape` and take every region-carrying session offline: the fixture
        // agreed with the validator, and neither agreed with the current writer.
        // Keeping the producer's real value here is what makes every case below exercise the
        // shape production actually persists.
        record: { target, witness: outcome.witness, sourceDescription: "" },
    }
}

/**
 * The AUTHORING message — the assistant step carrying the prune/extract-distill call that wrote
 * the revision. Distinct from the callback message on purpose: a `tool-call` commit boundary and
 * an `authoredKey` both resolve against a TOOL part, so pointing them at the callback's synthetic
 * text part fails closed. An earlier draft of this file did exactly that, and the fork test
 * caught it — the evidence carried while the journal silently did not.
 */
const authoringMessage = (messageId: string, partId: string, callId: string, sessionID = PARENT): any => ({
    info: { id: messageId, role: "assistant", sessionID, time: { created: 1_756_000_200_000 } },
    parts: [
        { id: nextId("prt_"), type: "step-start" },
        { id: partId, type: "tool", tool: "extract-distill", callID: callId, state: { status: "completed" } },
    ],
})

const revision = (callId: string, messageId: string, partId: string): any => ({
    representation: { kind: "extract-distill", text: "distilled body" },
    commit: { kind: "tool-call", messageId, partId, callId },
    authoredKey: {
        messageOrdinal: 0,
        messageCreatedAt: 1_756_000_200_000,
        messageId,
        partIndex: 1,
        partId,
        callId,
    },
    source: "extract-distill",
})

/** A well-formed current-version sidecar, into which each case injects its own defect. */
function v6Sidecar(over: Record<string, unknown> = {}): any {
    return {
        manage: { toolIds: [], messageIds: [], regionRevisions: {}, regionEvidence: {} },
        stats: { manageTokenCounter: 0, totalManageTokens: 0 },
        compressSummaries: [],
        persistedVersion: REGION_STATE_VERSION,
        lastUpdated: new Date().toISOString(),
        ...over,
    }
}

const validate = (payload: any) =>
    validatePersistedV4(payload, PERSISTED_VERSION, "ses_v6", join(ICM_DIR, "ses_v6.json"))

// =============================================================================================
// THE VERSION CASCADE — what the bump makes testable for the first time
// =============================================================================================
describe("CP-040 B4 — the version cascade at v6", () => {
    it("CONTROL: the three constants are distinct in the ways that matter", () => {
        // ABSOLUTE, deliberately not derived from each other: an expectation computed from the
        // constant under test tracks a bad edit instead of catching it.
        assert.equal(PERSISTED_VERSION, 6, "this suite's discriminations exist only at v6")
        assert.equal(RESET_SEMANTICS_VERSION, 5, "the reset boundary must not move with a bump")
        assert.equal(V4_CONVERSION_VERSION, 4, "the conversion boundary must not move with a bump")
        assert.equal(REGION_STATE_VERSION, 6)

        // THE SEPARATION ITSELF. While reset and currency coincided at 5, substituting one for
        // the other at `state.ts` failed NOTHING (measured at CP-040 4e: 1917 pass, 0 fail).
        // This is the assertion that says the coincidence is over.
        assert.ok(
            PERSISTED_VERSION > RESET_SEMANTICS_VERSION,
            "reset semantics and currency must no longer coincide",
        )
    })

    it("CONTROL: REGION_STATE_VERSION's own coincidence is disclosed, not assumed away", () => {
        // HONEST STATEMENT OF WHAT THIS SUITE CANNOT YET PROVE, mirroring the SEAM 3 control in
        // `v4-migration.test.ts` — and MEASURED rather than argued.
        //
        // `REGION_STATE_VERSION` was minted so that "does this file carry region state?" never
        // becomes "is this file current?". But the two are BOTH 6 today, so substituting
        // `PERSISTED_VERSION` at `state.ts`'s restore gate is behaviour-identical: measured at
        // this commit, the full suite stayed 2032 tests / 0 fail under exactly that edit.
        //
        // That is the SAME shape as the defect CP-036 met at v5, where the equivalent
        // substitution also failed nothing — and which became silent state loss the instant the
        // constants diverged. The constant is therefore justified PROSPECTIVELY and pinned only
        // absolutely, below; the discriminating test becomes possible at v7 and is owed then.
        assert.equal(REGION_STATE_VERSION, 6, "the region boundary must not move with a bump")

        // A DEBT GATE, not a coincidence report. The two branches here used to be `assert.ok(true)`
        // and `assert.ok(PERSISTED_VERSION > REGION_STATE_VERSION)` — and the second is the defect:
        // it goes GREEN at v7, which is the exact moment the owed substitution test first becomes
        // WRITABLE. The debt would have retired itself silently, on a bump that had nothing to do
        // with it. So the divergence now FAILS, and the only way to clear it is to write the
        // discriminating test and delete this guard.
        if (PERSISTED_VERSION !== REGION_STATE_VERSION) {
            assert.fail(
                `PERSISTED_VERSION (${PERSISTED_VERSION}) has diverged from REGION_STATE_VERSION ` +
                    `(${REGION_STATE_VERSION}). The substitution test owed since the v6 bump is now ` +
                    `writable: restore a sidecar stamped REGION_STATE_VERSION and prove the region ` +
                    `gate still admits its region state, while substituting PERSISTED_VERSION at ` +
                    `that gate refuses it. Write that test, then delete this guard.`,
            )
        }
    })

    it("a v5 sidecar still restores its reset fields — the substitution's blast radius", async () => {
        // THE DEFECT THIS PINS: rewriting `state.ts`'s `>= RESET_SEMANTICS_VERSION` to
        // `>= PERSISTED_VERSION` refuses reset fields to every sidecar written before this bump,
        // which at v6 is EVERY EXISTING SESSION. Keyed to the reset constant, this stays a real
        // boundary test at every future bump rather than drifting up with currency.
        const sessionId = "ses_v5reset"
        await fs.writeFile(
            join(ICM_DIR, `${sessionId}.json`),
            JSON.stringify({
                manage: { toolIds: [], messageIds: [] },
                stats: { manageTokenCounter: 0, totalManageTokens: 0 },
                compressSummaries: [],
                persistedVersion: RESET_SEMANTICS_VERSION,
                capacityManagementOccurred: true,
                resetNoticeShown: true,
                lastUpdated: new Date().toISOString(),
            }),
            "utf-8",
        )
        const state = createSessionState()
        state.sessionId = sessionId
        await restoreFromPersistence(state, sessionId, noopLogger)
        assert.equal(state.capacityManagementOccurred, true)
        assert.equal(state.resetNoticeShown, true)
    })

    it("the v6 stamp does NOT re-arm the v3→v4 conversion for an already-converted file", async () => {
        // THE INHERITED HAZARD, checked rather than assumed: a bump keyed on currency would hand
        // every already-converted sidecar to `migratePersistedStateToV4`, which overwrites the
        // compression journal with legacy skeletons and destroys exact undo. `state.ts` keys on
        // `V4_CONVERSION_VERSION`, so a v4-or-later file must NOT be pending.
        const sessionId = "ses_v5notpending"
        await fs.writeFile(
            join(ICM_DIR, `${sessionId}.json`),
            JSON.stringify({
                manage: { toolIds: [], messageIds: [], revisions: {} },
                stats: { manageTokenCounter: 0, totalManageTokens: 0 },
                compressSummaries: [],
                compressJournal: [],
                persistedVersion: REGION_STATE_VERSION - 1,
                lastUpdated: new Date().toISOString(),
            }),
            "utf-8",
        )
        const state = createSessionState()
        state.sessionId = sessionId
        await restoreFromPersistence(state, sessionId, noopLogger)
        assert.equal(state.legacyPersistedMigrationPending, false)

        // POSITIVE CONTROL: a genuinely pre-v4 file DOES still arm it, so the negative above is
        // discrimination rather than a predicate that never fires.
        const legacyId = "ses_v3pending"
        await fs.writeFile(
            join(ICM_DIR, `${legacyId}.json`),
            JSON.stringify({
                manage: { toolIds: [], messageIds: [] },
                stats: { manageTokenCounter: 0, totalManageTokens: 0 },
                compressSummaries: [],
                persistedVersion: V4_CONVERSION_VERSION - 1,
                lastUpdated: new Date().toISOString(),
            }),
            "utf-8",
        )
        const legacy = createSessionState()
        legacy.sessionId = legacyId
        await restoreFromPersistence(legacy, legacyId, noopLogger)
        assert.equal(legacy.legacyPersistedMigrationPending, true)
    })
})

// =============================================================================================
// DECODE — a real predecessor payload, produced by the production writer
// =============================================================================================
describe("CP-040 §5.2 — decoding the immediate predecessor", () => {
    /**
     * A v5 payload produced BY THE PRODUCTION WRITER and then reduced by exactly B4's delta.
     *
     * NOT hand-enumerated, and the difference is not cosmetic: a typed-out fixture records what
     * someone remembered production wrote on the day they typed it, and falls behind one field
     * at a time. Every field here except the two B4 added is whatever
     * `snapshotPersistedSessionState` actually emits today.
     *
     * The version is `REGION_STATE_VERSION - 1` — "the version below region state" — and NOT
     * `RESET_SEMANTICS_VERSION`, though both are 5. They are 5 for unrelated reasons, and keying
     * this fixture to the reset boundary would be the same structural-proxy substitution this
     * wave has now hit five times.
     */
    function productionDerivedV5(state: any): any {
        const current = snapshotPersistedSessionState(state)
        assert.equal(current.persistedVersion, PERSISTED_VERSION, "writer must stamp current")
        assert.ok(
            current.manage.regionRevisions !== undefined && current.manage.regionEvidence !== undefined,
            "the writer must emit both region keys, or reducing them proves nothing",
        )
        const { regionRevisions, regionEvidence, ...manage } = current.manage
        return { ...current, manage, persistedVersion: REGION_STATE_VERSION - 1 }
    }

    it("the production writer emits both region keys unconditionally", () => {
        const snap = snapshotPersistedSessionState(createSessionState())
        assert.deepEqual(snap.manage.regionRevisions, {})
        assert.deepEqual(snap.manage.regionEvidence, {})
        assert.equal(snap.persistedVersion, REGION_STATE_VERSION)
    })

    it("a production-derived v5 payload validates, and decodes to the exact empty form", async () => {
        const sessionId = "ses_realv5"
        const payload = productionDerivedV5(createSessionState())
        assert.equal("regionRevisions" in payload.manage, false, "the reduction must actually remove them")

        // Validation must not demand region keys below the boundary...
        validatePersistedV4(payload, PERSISTED_VERSION, sessionId, "f.json")

        // ...and restore must produce the empty form rather than undefined, so every consumer
        // reads a store rather than a maybe-store.
        await fs.writeFile(join(ICM_DIR, `${sessionId}.json`), JSON.stringify(payload), "utf-8")
        const state = createSessionState()
        state.sessionId = sessionId
        await restoreFromPersistence(state, sessionId, noopLogger)
        assert.deepEqual(state.manage.regionRevisions, {})
        assert.deepEqual(state.manage.regionEvidence, {})
    })

    it("round-trips: a v6 graph survives save → load → restore intact", async () => {
        const sessionId = "ses_roundtrip"
        const messageId = nextId("msg_cb")
        const partId = nextId("prt_cb")
        const callId = nextId("toolu_")
        const messages = [taskStartMessage(callId), callbackMessage(messageId, partId)]
        const { key, record } = evidenceFromClassifier(messages, messageId, partId)

        const state = createSessionState()
        state.manage.regionEvidence[key] = record
        state.manage.regionRevisions[key] = [revision(callId, messageId, partId)]

        const payload = snapshotPersistedSessionState(state)
        await fs.writeFile(join(ICM_DIR, `${sessionId}.json`), JSON.stringify(payload), "utf-8")

        const restoredState = createSessionState()
        restoredState.sessionId = sessionId
        await restoreFromPersistence(restoredState, sessionId, noopLogger)

        // RECOMPUTE-AND-COMPARE, not "is anything persisted": the restored key must equal the
        // key recomputed from the restored record's own target. A test that a key EXISTS passes
        // on a forged one.
        const restoredKeys = Object.keys(restoredState.manage.regionEvidence)
        assert.equal(restoredKeys.length, 1)
        assert.equal(
            asyncRegionKey(restoredState.manage.regionEvidence[restoredKeys[0]].target),
            restoredKeys[0],
        )
        assert.equal(
            restoredState.manage.regionEvidence[key].witness.canonicalTextSha256,
            record.witness.canonicalTextSha256,
        )
        assert.equal(restoredState.manage.regionRevisions[key].length, 1)
        assert.equal(restoredState.manage.regionRevisions[key][0].representation.text, "distilled body")
    })
})

// =============================================================================================
// STRICTNESS — §5.2 row 3: abort, never degrade to empty
// =============================================================================================
describe("CP-040 §5.2 — a v6 graph is strict", () => {
    it("CONTROL: the well-formed sidecar passes, so every rejection below discriminates", () => {
        validate(v6Sidecar())
    })

    it("refuses a v6 file missing the region keys entirely", () => {
        // Degrading to empty here is the exact "load it as empty" outcome PersistedStateError
        // exists to refuse — it would resurrect callback bodies the agent had removed.
        assert.throws(
            () => validate(v6Sidecar({ manage: { toolIds: [], messageIds: [] } })),
            (e: any) => e instanceof PersistedStateError && /required from v6/.test(e.message),
        )
    })

    it("ADMITS the empty sourceDescription the writer actually emits, and still refuses absence", () => {
        // THE REGRESSION. `isNonEmptyString` here was unsatisfiable by construction: the only
        // producer defaults the field to `""`, so a well-formed graph decoded clean and then died
        // on this check. It reached production and blocked a live session outright — the failure
        // is at LOAD, so nothing warns at write time and the file is only discovered on resume.
        //
        // The CONTROL above already covers the empty-string case now that the fixture carries the
        // producer's real value, which is the point; this states it as its own named claim so a
        // future tightening has to argue with a test rather than merely pass one.
        const messageId = nextId("msg_cb")
        const partId = nextId("prt_cb")
        const messages = [taskStartMessage(nextId("toolu_")), callbackMessage(messageId, partId)]
        const { key, record } = evidenceFromClassifier(messages, messageId, partId)
        assert.equal(record.sourceDescription, "", "fixture must carry the writer's real value")

        const graph = (sourceDescription: unknown) => ({
            manage: {
                toolIds: [],
                messageIds: [],
                regionRevisions: {},
                regionEvidence: { [key]: { ...record, sourceDescription } },
            },
        })
        validate(v6Sidecar(graph("")))
        validate(v6Sidecar(graph("Challenge CP054 design")))

        // NEGATIVE CONTROLS — presence is still the contract. Loosening to `typeof === "string"`
        // must not slide into accepting anything, or the check stops discriminating at all.
        for (const bad of [undefined, null, 42, {}]) {
            assert.throws(
                () => validate(v6Sidecar(graph(bad))),
                (e: any) => e instanceof PersistedStateError && /lacks sourceDescription/.test(e.message),
                `a ${typeof bad} description must still be refused`,
            )
        }
    })

    it("refuses a stored key that is not its own target's canonical key", () => {
        const messageId = nextId("msg_cb")
        const partId = nextId("prt_cb")
        const messages = [taskStartMessage(nextId("toolu_")), callbackMessage(messageId, partId)]
        const { record } = evidenceFromClassifier(messages, messageId, partId)
        assert.throws(
            () =>
                validate(
                    v6Sidecar({
                        manage: {
                            toolIds: [],
                            messageIds: [],
                            regionRevisions: {},
                            regionEvidence: { "forged-key": record },
                        },
                    }),
                ),
            (e: any) => e instanceof PersistedStateError && /canonical key/.test(e.message),
        )
    })

    it("refuses a revision addressed to a target no evidence record covers", () => {
        assert.throws(
            () =>
                validate(
                    v6Sidecar({
                        manage: {
                            toolIds: [],
                            messageIds: [],
                            regionEvidence: {},
                            regionRevisions: { "dangling-key": [revision("c", "m", "p")] },
                        },
                    }),
                ),
            (e: any) => e instanceof PersistedStateError && /resolve to no evidence/.test(e.message),
        )
    })

    it("accepts an evidenced-but-unrevised target — the converse is NOT an error", () => {
        // §3.5.1: "a target can be evidenced without yet being revised". Requiring the reverse
        // direction of referential integrity would fail valid graphs, so this pins the asymmetry.
        const messageId = nextId("msg_cb")
        const partId = nextId("prt_cb")
        const messages = [taskStartMessage(nextId("toolu_")), callbackMessage(messageId, partId)]
        const { key, record } = evidenceFromClassifier(messages, messageId, partId)
        validate(
            v6Sidecar({
                manage: { toolIds: [], messageIds: [], regionRevisions: {}, regionEvidence: { [key]: record } },
            }),
        )
    })

    it("refuses evidence whose target disagrees with its own witness", () => {
        const messageId = nextId("msg_cb")
        const partId = nextId("prt_cb")
        const messages = [taskStartMessage(nextId("toolu_")), callbackMessage(messageId, partId)]
        const { key, record } = evidenceFromClassifier(messages, messageId, partId)
        const tampered = { ...record, witness: { ...record.witness, partId: "prt_someone_else" } }
        assert.throws(
            () =>
                validate(
                    v6Sidecar({
                        manage: {
                            toolIds: [],
                            messageIds: [],
                            regionRevisions: {},
                            regionEvidence: { [key]: tampered },
                        },
                    }),
                ),
            (e: any) => e instanceof PersistedStateError && /disagrees with its own witness/.test(e.message),
        )
    })

    it("refuses two regions binding the same source Task episode", () => {
        // §5.2's "unique active sourceTaskCallId pairing per episode". Two bindings mean the
        // one-to-one pairing the witness asserts was violated, and neither can be trusted.
        const a = nextId("msg_cb")
        const b = nextId("msg_cb")
        const pa = nextId("prt_cb")
        const pb = nextId("prt_cb")
        const first = evidenceFromClassifier(
            [taskStartMessage(nextId("toolu_")), callbackMessage(a, pa)],
            a,
            pa,
        )
        const second = evidenceFromClassifier(
            [taskStartMessage(nextId("toolu_")), callbackMessage(b, pb)],
            b,
            pb,
        )
        const collided = {
            ...second.record,
            witness: { ...second.record.witness, sourceTaskCallId: first.record.witness.sourceTaskCallId },
        }
        assert.throws(
            () =>
                validate(
                    v6Sidecar({
                        manage: {
                            toolIds: [],
                            messageIds: [],
                            regionRevisions: {},
                            regionEvidence: { [first.key]: first.record, [second.key]: collided },
                        },
                    }),
                ),
            (e: any) => e instanceof PersistedStateError && /rebinds source call/.test(e.message),
        )
    })

    it("refuses an array where a region store belongs", () => {
        // `typeof [] === "object"`, so the obvious two-clause guard admits one; the walk would
        // then iterate indices as region keys and fail with a misleading message.
        assert.throws(
            () =>
                validate(
                    v6Sidecar({
                        manage: { toolIds: [], messageIds: [], regionRevisions: {}, regionEvidence: [] },
                    }),
                ),
            (e: any) => e instanceof PersistedStateError && /not an object/.test(e.message),
        )
    })

    it("does NOT apply region strictness below the boundary", () => {
        // The same defect that aborts at v6 must pass at v5, or the gate is not a gate.
        validatePersistedV4(
            {
                manage: { toolIds: [], messageIds: [] },
                stats: {},
                compressSummaries: [],
                persistedVersion: REGION_STATE_VERSION - 1,
            },
            PERSISTED_VERSION,
            "ses",
            "f.json",
        )
    })
})

// =============================================================================================
// FORK — §5.5: the witness is re-derived in the child, never remapped
// =============================================================================================
describe("CP-040 §5.5 — forking the region graph", () => {
    function forkScenario(opts: { copySourceTask?: boolean; mapPart?: boolean } = {}) {
        const copySourceTask = opts.copySourceTask ?? true
        const mapPart = opts.mapPart ?? true

        const srcMessageId = nextId("msg_srccb")
        const srcPartId = nextId("prt_srccb")
        const childMessageId = nextId("msg_tgtcb")
        const childPartId = nextId("prt_tgtcb")
        const callId = nextId("toolu_")

        // The authoring call is a SEPARATE occurrence from the managed region, and both halves
        // must exist in the child or the revision cannot be replayed there.
        const srcAuthorMessageId = nextId("msg_srcauth")
        const srcAuthorPartId = nextId("prt_srcauth")
        const childAuthorMessageId = nextId("msg_tgtauth")
        const childAuthorPartId = nextId("prt_tgtauth")
        const authorCallId = nextId("toolu_auth")

        const sourceMessages = [taskStartMessage(callId), callbackMessage(srcMessageId, srcPartId)]
        const { key, record } = evidenceFromClassifier(sourceMessages, srcMessageId, srcPartId)

        const targetMessages = [
            taskStartMessage(callId),
            callbackMessage(childMessageId, childPartId),
            authoringMessage(childAuthorMessageId, childAuthorPartId, authorCallId),
        ]

        const source: any = {
            manage: {
                toolIds: [],
                messageIds: [],
                origins: {},
                regionEvidence: { [key]: record },
                regionRevisions: {
                    [key]: [revision(authorCallId, srcAuthorMessageId, srcAuthorPartId)],
                },
            },
            compressSummaries: [],
            compressJournal: [],
            legacyCompressedMessageIds: [],
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            persistedVersion: REGION_STATE_VERSION,
            lastUpdated: new Date().toISOString(),
        }
        const input: any = {
            sourceSessionID: PARENT,
            targetSessionID: PARENT,
            messageIDMap: {
                [srcMessageId]: childMessageId,
                [srcAuthorMessageId]: childAuthorMessageId,
            },
            partIDMap: {
                ...(mapPart ? { [srcPartId]: childPartId } : {}),
                [srcAuthorPartId]: childAuthorPartId,
            },
            copiedCallIDs: copySourceTask ? [callId] : [],
        }
        return { source, input, targetMessages, childMessageId, childPartId, sourceKey: key }
    }

    it("carries a region whose callback survived — under a RECOMPUTED key", () => {
        const s = forkScenario()
        const forked = remapForkedState(s.source, s.input, s.targetMessages)

        const keys = Object.keys(forked.manage.regionEvidence)
        assert.equal(keys.length, 1, "the surviving region must be carried")
        assert.notEqual(keys[0], s.sourceKey, "the key must be RECOMPUTED, never copied")
        assert.equal(forked.manage.regionEvidence[keys[0]].target.parentMessageId, s.childMessageId)
        assert.equal(forked.manage.regionEvidence[keys[0]].target.partId, s.childPartId)

        // THE WITNESS IS THE CHILD'S OWN, not the parent's remapped copy.
        assert.equal(forked.manage.regionEvidence[keys[0]].witness.parentMessageId, s.childMessageId)
        assert.equal(forked.manage.regionEvidence[keys[0]].witness.partId, s.childPartId)
        assert.equal(asyncRegionKey(forked.manage.regionEvidence[keys[0]].target), keys[0])

        // The journal travels with it, re-keyed to match.
        assert.equal(forked.manage.regionRevisions[keys[0]].length, 1)
    })

    it("drops a region whose part was not copied — expected prefix absence", () => {
        const s = forkScenario({ mapPart: false })
        const forked = remapForkedState(s.source, s.input, s.targetMessages)
        assert.deepEqual(forked.manage.regionEvidence, {})
        assert.deepEqual(forked.manage.regionRevisions, {}, "an orphaned journal entry must not survive")
    })

    it("drops a region whose correlating Task start was not copied", () => {
        // §5.5 states this is CORRECT behaviour, not migration loss: the child shows the raw
        // callback rather than a body whose provenance points outside its own transcript.
        const s = forkScenario({ copySourceTask: false })
        const forked = remapForkedState(s.source, s.input, s.targetMessages)
        assert.deepEqual(forked.manage.regionEvidence, {})
    })

    it("carries the empty pair without cost when the source holds no regions", () => {
        const s = forkScenario()
        s.source.manage.regionEvidence = {}
        s.source.manage.regionRevisions = {}
        const forked = remapForkedState(s.source, s.input, s.targetMessages)
        assert.deepEqual(forked.manage.regionEvidence, {})
        assert.deepEqual(forked.manage.regionRevisions, {})
        // The fields must be PRESENT, not absent: v6 requires them, and a fork that omits them
        // writes a file its own validator would refuse.
        assert.ok("regionEvidence" in forked.manage && "regionRevisions" in forked.manage)
    })

    it("a forked v6 literal still validates — the closed-literal completeness check", () => {
        const s = forkScenario()
        const forked = remapForkedState(s.source, s.input, s.targetMessages)
        validatePersistedV4(forked, PERSISTED_VERSION, "ses_forked", "f.json")
    })
})

// =============================================================================================
// RESUME RECONCILIATION — §5.4: a persisted witness is never trusted as a claim
// =============================================================================================
describe("CP-040 §5.4 — re-deriving restored witnesses against fresh raw", () => {
    function restoredGraph() {
        const messageId = nextId("msg_cb")
        const partId = nextId("prt_cb")
        const authorCallId = nextId("toolu_auth")
        const messages = [taskStartMessage(nextId("toolu_")), callbackMessage(messageId, partId)]
        const { key, record } = evidenceFromClassifier(messages, messageId, partId)
        const evidence = { [key]: record }
        const revisions = { [key]: [revision(authorCallId, nextId("msg_a"), nextId("prt_a"))] }
        return { messages, key, record, evidence, revisions, messageId, partId }
    }

    it("CONTROL: a corroborating target survives, with its journal intact", () => {
        const g = restoredGraph()
        const out = reconcileRestoredRegionEvidence(
            g.evidence,
            g.revisions,
            classifyAsyncCallbacks(g.messages),
        )
        assert.deepEqual(out.dropped, [])
        assert.deepEqual(out.quarantined, [])
        assert.ok(out.evidence[g.key], "the corroborated target must survive")
        assert.equal(out.revisions[g.key].length, 1, "its journal must survive with it")
    })

    it("DROPS a target whose raw callback is gone — the legitimate case", () => {
        const g = restoredGraph()
        // Reconciled against a snapshot that no longer holds the callback: compaction, deletion,
        // or an episode that never finalized. Expected, not alarming.
        const out = reconcileRestoredRegionEvidence(g.evidence, g.revisions, classifyAsyncCallbacks([]))
        assert.deepEqual(out.dropped, [g.key])
        assert.deepEqual(out.quarantined, [], "an absent source is NOT corruption")
        assert.deepEqual(out.evidence, {})
    })

    it("QUARANTINES a present target whose stored hash no longer matches the raw bytes", () => {
        // THE DEFECT THIS EXISTS TO STOP: the callback still classifies, so `commitSurvives`
        // alone would happily replay the stored body over bytes it was never authored against.
        const g = restoredGraph()
        const tampered = {
            [g.key]: {
                ...g.record,
                witness: { ...g.record.witness, canonicalTextSha256: "f".repeat(64) },
            },
        }
        const out = reconcileRestoredRegionEvidence(
            tampered,
            g.revisions,
            classifyAsyncCallbacks(g.messages),
        )
        assert.deepEqual(out.quarantined, [g.key])
        assert.deepEqual(out.dropped, [], "a present-but-disagreeing source is NOT a legitimate drop")
    })

    it("QUARANTINES a target whose stored episode correlation no longer matches", () => {
        const g = restoredGraph()
        const tampered = {
            [g.key]: {
                ...g.record,
                witness: { ...g.record.witness, sourceTaskCallId: "toolu_someone_else" },
            },
        }
        const out = reconcileRestoredRegionEvidence(
            tampered,
            g.revisions,
            classifyAsyncCallbacks(g.messages),
        )
        assert.deepEqual(out.quarantined, [g.key])
    })

    it("THE JOURNAL DIES WITH ITS EVIDENCE — the whole safety property", () => {
        // Retiring the evidence while leaving the revisions would leave exactly the state this
        // pass exists to prevent: a stored body that still replays with nothing left to check it
        // against. `materializeActiveAsyncRegion` reads the journal and never the evidence, so an
        // orphaned revision is not inert — it is the live defect.
        const g = restoredGraph()
        for (const [label, stored] of [
            ["dropped", classifyAsyncCallbacks([])],
            [
                "quarantined",
                classifyAsyncCallbacks(g.messages),
            ],
        ] as const) {
            const evidence =
                label === "quarantined"
                    ? {
                          [g.key]: {
                              ...g.record,
                              witness: { ...g.record.witness, canonicalTextSha256: "a".repeat(64) },
                          },
                      }
                    : g.evidence
            const out = reconcileRestoredRegionEvidence(evidence, g.revisions, stored)
            assert.equal(
                out.revisions[g.key],
                undefined,
                `a ${label} target must leave no replayable revision behind`,
            )
        }
    })

    it("arms the resume pass only for a NON-EMPTY restored graph", async () => {
        // The ordinary session must pay nothing: an empty graph has no witness to check, and
        // arming there would run a classification pass to answer a question with no subject.
        const emptyId = "ses_armempty"
        const state = createSessionState()
        await fs.writeFile(
            join(ICM_DIR, `${emptyId}.json`),
            JSON.stringify(snapshotPersistedSessionState(state)),
            "utf-8",
        )
        const restoredEmpty = createSessionState()
        restoredEmpty.sessionId = emptyId
        await restoreFromPersistence(restoredEmpty, emptyId, noopLogger)
        assert.equal(restoredEmpty.regionReconciliationPending, false)

        // POSITIVE CONTROL: a non-empty graph DOES arm it, so the negative above is
        // discrimination rather than a flag that never sets.
        const g = restoredGraph()
        const loaded = createSessionState()
        loaded.manage.regionEvidence = g.evidence
        const fullId = "ses_armfull"
        await fs.writeFile(
            join(ICM_DIR, `${fullId}.json`),
            JSON.stringify(snapshotPersistedSessionState(loaded)),
            "utf-8",
        )
        const restoredFull = createSessionState()
        restoredFull.sessionId = fullId
        await restoreFromPersistence(restoredFull, fullId, noopLogger)
        assert.equal(restoredFull.regionReconciliationPending, true)
    })
})
