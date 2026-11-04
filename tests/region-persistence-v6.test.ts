import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs/promises"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { tmpdir } from "os"
import { historicalV6Snapshot } from "./output-authority-fixtures.js"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { createDistillTool } from "../lib/tools/distill"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { readPolicyView, type PolicyBasis } from "../lib/host/v2/policy-view"
import type { ShellResultSpan } from "../lib/host/v2/shell-rows"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import { FORK_REGION_RESTORATION, isForkRegionRestoration } from "../lib/host/v2/fork-regions"
import { pendingRestorations } from "../lib/host/v2/restoration-facts"
import { restorationPricer } from "../lib/host/v2/restoration-pricing"
import { renderApplicationViews } from "../lib/host/v2/application-accounting"

/**
 * CP-040 §5.2/§5.4/§5.5 (lane B4) — the v6 durable region graph.
 *
 * SCOPE. Historical v5/v6 admission, current serialization, graph validation and witness
 * reconciliation are retained component tests. Their directly constructed journals isolate
 * those kernels from authoring. The fork section separately executes current tool authoring,
 * C0 record copy and the real reader; it is not a v1 custody runtime or an M3 converter test.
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

/** A historical v6 sidecar, into which each case injects its own defect. */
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
        assert.equal(PERSISTED_VERSION, 7, "current envelope currency is independent of historical region semantics")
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

    it("a nonempty historical v6 region survives v7 admission; missing evidence refuses atomically", async () => {
        const messageId = nextId("msg_oldregion"), partId = nextId("prt_oldregion"), callId = nextId("toolu_")
        const messages = [taskStartMessage(callId), callbackMessage(messageId, partId)]
        const { key, record } = evidenceFromClassifier(messages, messageId, partId)
        const payload = v6Sidecar({ manage: { toolIds: [], revisions: {},
            regionRevisions: { [key]: [revision(callId, messageId, partId)] }, regionEvidence: { [key]: record } } })
        assert.equal(payload.persistedVersion, 6)
        assert.ok(payload.persistedVersion < PERSISTED_VERSION, "currency cannot be the region acceptance floor")
        await fs.writeFile(join(ICM_DIR, "ses_region_debt.json"), JSON.stringify(payload), "utf-8")
        const restored = createSessionState()
        assert.ok(await restoreFromPersistence(restored, "ses_region_debt", noopLogger, messages))
        assert.equal(restored.manage.regionRevisions[key][0].representation.text, "distilled body")
        assert.deepEqual(restored.manage.regionEvidence[key], record)
        const malformed = structuredClone(payload)
        malformed.manage.regionEvidence = {}
        await fs.writeFile(join(ICM_DIR, "ses_region_debt_bad.json"), JSON.stringify(malformed), "utf-8")
        const refused = createSessionState()
        assert.equal(await restoreFromPersistence(refused, "ses_region_debt_bad", noopLogger, messages), null)
        assert.ok(refused.persistedStateUnreadable, "restore records the fail-closed refusal instead of initializing empty")
        assert.deepEqual(refused.manage.regionRevisions, {}, "no partial graph survives failed admission")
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
        assert.ok(await restoreFromPersistence(state, sessionId, noopLogger, []))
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
        assert.ok(await restoreFromPersistence(state, sessionId, noopLogger, []))
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)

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
        assert.ok(await restoreFromPersistence(legacy, legacyId, noopLogger, []))
        assert.equal(Object.hasOwn(legacy, "legacyPersistedMigrationPending"), false, "atomic historical migration completes before live installation")
        assert.equal(snapshotPersistedSessionState(legacy).persistedVersion, PERSISTED_VERSION)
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
        const current = historicalV6Snapshot()
        assert.equal(current.persistedVersion, 6, "historical fixture cannot track the current writer")
        assert.ok(
            current.manage.regionRevisions !== undefined && current.manage.regionEvidence !== undefined,
            "the writer must emit both region keys, or reducing them proves nothing",
        )
        const { regionRevisions, regionEvidence, ...manage } = current.manage
        return { ...current, manage, persistedVersion: REGION_STATE_VERSION - 1 }
    }

    it("the production writer emits both region keys unconditionally", () => {
        const snap = snapshotPersistedSessionState(createSessionState())
        assert.deepEqual(snap.session.manage.regionRevisions, {})
        assert.deepEqual(snap.session.manage.regionEvidence, {})
        assert.equal(snap.persistedVersion, PERSISTED_VERSION)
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
        assert.ok(await restoreFromPersistence(state, sessionId, noopLogger, []))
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
        await restoreFromPersistence(restoredState, sessionId, noopLogger, messages)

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
// FORK — §5.5 meaning, through the current Core record producer and real reader
// =============================================================================================
describe("CP-040 §5.5 — current region record copy and reconstruction", () => {
    // PORT_M: recomputed child keys/witnesses, revision authorship, no orphan, empty stores.
    // RETIRE_H: supplied partIDMap/copiedCallIDs and the publisher's closed v6 sidecar literal
    // (old cases 2/3/5) are v1 custody implementations. Their M obligations remain:
    // missing correlation must not strand the child or keep an unsupported managed body.
    // R83's read-only foreign projection and first-preparation repair are separate
    // guarantees. The retained codec below is
    // component evidence only; M3 historical-region conversion/report is separate again.
    async function regionScene(managed = true, versions = 1) {
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) {
                config.contextAwareness.thresholds.managementPhase = 1
                config.contextAwareness.accumulationInterval.optimize = 10000000
            } })
        try {
            const child = "ses_v6_native_worker", callback = "msg_v6_callback", launch = "msg_v6_launch"
            const rawText = `<subagent sessionID="${child}" state="completed" description="region work">\noriginal region body\n</subagent>`
            const start = h.append({ id: launch, type: "assistant", agent: "build",
                model: { providerID: "openai", id: "gpt-6.1-sol" }, finish: "tool-calls",
                time: { created: 1000, completed: 1001 },
                content: [{ ...tool("call_v6_launch", "Async task started", "subagent", { description: "region work", prompt: "research" }),
                    state: { status: "completed", input: { description: "region work", prompt: "research" },
                        content: [{ type: "text", text: "Async task started" }],
                        metadata: { status: "running", sessionID: child, notificationID: callback } } }] })
            h.append({ id: callback, type: "synthetic", text: rawText, description: "region work",
                metadata: { source: "subagent", childID: child, state: "completed" } })
            await h.prepare("msg_v6_stage")
            const original = await h.services.toolBridge.readPolicyView(h.sid)
            assert.equal(classifyAsyncCallbacks(original.rawMessages).get(callback)?.kind, "classified")
            for (let version = 0; managed && version < versions; version++) {
                const suffix = version ? `_${version}` : ""
                const stage = `msg_v6_stage${suffix}`, stageCall = `call_v6_stage${suffix}`
                if (version) await h.prepare(stage)
                const ref = h.state().messageRefs.byRawId.get(callback)
                assert.ok(ref, "actual Core labels must admit the callback message")
                const args = { targets: [{ id: `${ref}-task_result`, distillation: `distilled body${suffix}` }] }
                await h.complete(stage, undefined, [tool(stageCall, "staged", "extract-distill", args)])
                assert.match(await createDistillTool(h.toolContext).execute(args,
                    h.invocation(stage, stageCall)), /^Queued extract-distill/)
                await h.execute(`_v6${suffix}`)
                await h.complete(`msg_execute_v6${suffix}`, undefined, [tool(`call_execute_v6${suffix}`, "applied", "execute-management", {})])
                await h.prepare(`msg_v6_after${suffix}`)
                assert.equal(Object.keys(h.state().manage.regionRevisions).length, 1, "real staging/execution authored the region")
            }
            const presented = (await h.core.domain.bodies(h.sid, [callback as any], { presented: true, boundary: "latest" }))[0]
            assert.ok(presented.type === "synthetic")
            if (managed) {
                assert.match(presented.text, /\[extract-distill output\]\n\nDistilled:\ndistilled body/)
                assert.notEqual(presented.text, rawText, "the positive parent really presents its authored product")
            } else assert.equal(presented.text, rawText)
            return { h, callback, launch, start, rawText, managedText: presented.text }
        } catch (error) { await h.close(); throw error }
    }
    function readerState(sessionID: string) {
        const entry = createIcmV2SessionState<PolicyBasis, ShellResultSpan>()
        entry.policy = createSessionState()
        entry.policy!.sessionId = sessionID
        return entry
    }

    it("carries an actually authored region under the child's recomputed key, warm and cold", async () => {
        const { h, callback, rawText } = await regionScene()
        try {
            const sourceKey = Object.keys(h.state().manage.regionEvidence)[0]
            const authored = Object.values(h.state().manage.regionRevisions)[0][0]
            assert.deepEqual(authored.representation, { kind: "extract-distill", text: "[extract-distill output]\n\nDistilled:\ndistilled body" },
                "distill.ts's real formatter, not the unwrapped author input")
            const parent = structuredClone(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }))
            const sessionID = "ses_v6_region_fork" as typeof h.sid
            const fork = h.core.drive.fork({ sessionID, eventID: "evt_v6_region", through: h.core.drive.snapshot().clock })
            const childID = fork.event.rows.find(([source]) => source === callback)![1]
            const authorID = fork.event.rows.find(([source]) => source === "msg_v6_stage")![1]
            const executorID = fork.event.rows.find(([source]) => source === "msg_execute_v6")![1]
            const core = createFake([], { sessionID, snapshot: fork.snapshot })
            const warmEntry = readerState(sessionID)
            let expected: unknown
            for (const entry of [warmEntry, warmEntry, readerState(sessionID)]) {
                const read = await readPolicyView(core.domain, sessionID, entry, h.config, h.toolContext.logger)
                const evidence = entry.policy!.manage.regionEvidence, revisions = entry.policy!.manage.regionRevisions
                const keys = Object.keys(evidence)
                assert.equal(keys.length, 1)
                assert.notEqual(keys[0], sourceKey)
                const record = evidence[keys[0] as keyof typeof evidence]
                assert.equal(record.target.parentMessageId, childID)
                assert.equal(record.target.partId, `${childID}#0`)
                assert.equal(asyncRegionKey(record.target), keys[0])
                const classification = classifyAsyncCallbacks(read.rawMessages).get(childID)
                assert.equal(classification?.kind, "classified")
                assert.ok(classification?.kind === "classified")
                assert.deepEqual(record.witness, classification.witness, "fresh child raw, not a remapped proof")
                assert.equal(record.witness.parentSessionId, sessionID)
                assert.equal(record.sourceDescription, "")
                const journal = revisions[keys[0] as keyof typeof revisions]
                assert.equal(journal.length, 1)
                assert.deepEqual(journal[0].representation, authored.representation)
                assert.equal(journal[0].authoredKey?.messageId, authorID)
                assert.equal(journal[0].commit.kind, "tool-call")
                assert.equal((journal[0].commit as { messageId: string }).messageId, executorID)
                const graph = { evidence, revisions }
                if (expected) assert.deepEqual(graph, expected)
                // Old case 5's literal completeness is not Native custody. This checks only
                // the retained serializer/loader over a genuinely reconstructed graph.
                if (!expected) {
                    const serialized = snapshotPersistedSessionState(entry.policy)
                    assert.deepEqual(serialized.session.manage.regionEvidence, evidence)
                    assert.deepEqual(serialized.session.manage.regionRevisions, revisions)
                    await fs.writeFile(join(ICM_DIR, `${sessionID}.json`), JSON.stringify(serialized), "utf-8")
                    const decoded = createSessionState()
                    assert.ok(await restoreFromPersistence(decoded, sessionID, noopLogger, read.rawMessages))
                    assert.equal(decoded.persistedStateUnreadable, null)
                    assert.deepEqual({ evidence: decoded.manage.regionEvidence, revisions: decoded.manage.regionRevisions }, graph)
                }
                expected = structuredClone(graph)
            }
            const raw = await core.domain.bodies(sessionID, [childID], { presented: false })
            assert.equal(raw[0].type === "synthetic" && raw[0].text, rawText)
            assert.deepEqual(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }), parent)
        } finally { await h.close() }
    })

    it("a real prefix without the callback carries no orphaned region revision", async () => {
        const { h, callback, start } = await regionScene()
        try {
            const parent = structuredClone(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }))
            const sessionID = "ses_v6_absent_callback" as typeof h.sid
            const fork = h.core.drive.fork({ sessionID, eventID: "evt_v6_absent", through: start.seq })
            assert.equal(fork.event.rows.some(([source]) => source === callback), false)
            const core = createFake([], { sessionID, snapshot: fork.snapshot }), entry = readerState(sessionID)
            await readPolicyView(core.domain, sessionID, entry, h.config, h.toolContext.logger)
            assert.deepEqual(entry.policy!.manage.regionEvidence, {})
            assert.deepEqual(entry.policy!.manage.regionRevisions, {})
            assert.equal((await core.domain.view(sessionID, { presented: false })).records.length, 0)
            assert.deepEqual(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }), parent)
        } finally { await h.close() }
    })

    it("R83 foreign projection: an unpaired copied product stays Core-visible without owned region authority", async (t) => {
        const { h, callback, launch, rawText, managedText } = await regionScene()
        try {
            // Core does not copy an unfinished assistant. This is actual row selection,
            // not withdrawal of copiedCallIDs while leaving the launch in target raw.
            h.core.drive.reopen(launch as Parameters<typeof h.core.drive.reopen>[0])
            const parent = structuredClone(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }))
            const sessionID = "ses_v6_unpaired_callback" as typeof h.sid
            const fork = h.core.drive.fork({ sessionID, eventID: "evt_v6_unpaired", through: h.core.drive.snapshot().clock })
            assert.equal(fork.event.rows.some(([source]) => source === launch), false)
            assert.equal(fork.event.rows.some(([source]) => source === callback), true)
            const core = createFake([], { sessionID, snapshot: fork.snapshot }), entry = readerState(sessionID)
            const record = (await core.domain.view(sessionID, { presented: false })).records.find((record) => (record.meta as any)?.kind === "region")
            assert.ok(record,
                "the refusal must see an actual copied record, not an empty graph")
            const shown = (await core.domain.bodies(sessionID, [fork.event.rows.find(([source]) => source === callback)![1]],
                { presented: true, boundary: "latest" }))[0]
            assert.ok(shown.type === "synthetic")
            assert.equal(shown.text, managedText, "actual Core presentation still applies the frozen product")
            assert.notEqual(shown.text, rawText)
            t.diagnostic(JSON.stringify({ record: record.id, raw: rawText, presented: shown.text }))
            const read = await readPolicyView(core.domain, sessionID, entry, h.config, h.toolContext.logger)
            assert.deepEqual(entry.policy!.manage.regionEvidence, {})
            assert.deepEqual(entry.policy!.manage.regionRevisions, {}, "no region is manageable without its launch")
            assert.equal(read.messages.find((message) => message.info.id ===
                fork.event.rows.find(([source]) => source === callback)![1])?.parts
                .filter((part) => part.type === "text").map((part) => part.text).join(""), managedText)
            assert.equal(entry.latestViewRevision, (await core.domain.view(sessionID, { presented: false })).revision)
            const valued = renderApplicationViews({ basis: read.basis, counter: { kind: "chars", count: (text: string) => text.length,
                countBatch: (texts: string[]) => texts.join(" ").length }, finished: { graph: read.basis.policyGraph.graph,
                regions: read.basis.policyGraph.regions, state: entry.ownerState }, beforeInputs: [], afterInputs: [],
                effects: {} as any }, entry.policy!, h.config, h.toolContext.logger)
            for (const messages of [valued.before, valued.after]) assert.equal(messages.find((message) =>
                message.info.id === fork.event.rows.find(([source]) => source === callback)![1])?.parts
                .filter((part) => part.type === "text").map((part) => part.text).join(""), managedText,
                "application valuation also sees the actual frozen product, not raw callback bytes")
            const stillShown = (await core.domain.bodies(sessionID, [fork.event.rows.find(([source]) => source === callback)![1]],
                { presented: true, boundary: "latest" }))[0]
            assert.equal(stillShown.type === "synthetic" && stillShown.text, managedText,
                "a read-only foreign projection does not repair or retire Core presentation")
            assert.deepEqual(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }), parent)
        } finally { await h.close() }
    })

    it("R83 first cold child preparation retires the orphan and presents raw before owner installation", async (t) => {
        const { h, callback, launch, rawText, managedText } = await regionScene()
        let child: Awaited<ReturnType<typeof createA3Fixture>> | undefined
        try {
            h.core.drive.reopen(launch as Parameters<typeof h.core.drive.reopen>[0])
            const parent = structuredClone(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }))
            const sessionID = "ses_v6_owed_cold" as typeof h.sid
            const fork = h.core.drive.fork({ sessionID, eventID: "evt_v6_owed_cold", through: h.core.drive.snapshot().clock })
            const childID = fork.event.rows.find(([source]) => source === callback)![1]
            assert.equal(fork.event.rows.some(([source]) => source === launch), false)
            // Public snapshot/session options construct the actual assembly and a fresh counter
            // registry. Its first preparation/lifecycle may repair; a direct reader is NOT asked to.
            child = await createA3Fixture({ carrier: "allow", sessionID, snapshot: structuredClone(fork.snapshot),
                model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
                change(config) { config.contextAwareness.thresholds.managementPhase = 1
                    config.contextAwareness.accumulationInterval.optimize = 10000000 } })
            assert.notEqual(child.services, h.services)
            assert.equal(child.runtime.owner.sessions.size, 0, "the child starts with no policy/reader/accounting entry")
            const before = await child.core.domain.view(sessionID, { presented: false, boundary: "latest" })
            const copied = before.records.find((record) => (record.meta as any)?.kind === "region")
            assert.ok(copied, "the real parent application was copied, not manually seeded")
            const presentedBefore = await child.core.domain.bodies(sessionID, undefined, { presented: true, boundary: "latest" })
            const callbackBefore = presentedBefore.find((row) => row.id === childID)!
            assert.equal(callbackBefore.type === "synthetic" && callbackBefore.text, managedText)
            const unaffected = presentedBefore.filter((row) => row.id !== childID)
            let preparationError: string | null = null
            try { await child.prepare("msg_v6_owed_first") }
            catch (error) { preparationError = error instanceof Error ? error.message : String(error) }
            const after = await child.core.domain.view(sessionID, { presented: false, boundary: "latest" })
            const presentedAfter = await child.core.domain.bodies(sessionID, undefined, { presented: true, boundary: "latest" })
            const callbackAfter = presentedAfter.find((row) => row.id === childID)!
            const raw = (await child.core.domain.bodies(sessionID, [childID], { presented: false }))[0]
            assert.equal(raw.type === "synthetic" && raw.text, rawText, "repair must never rewrite callback raw")
            assert.deepEqual(presentedAfter.filter((row) => row.id !== childID), unaffected, "unrelated presented bodies remain unchanged")
            assert.deepEqual(await h.core.domain.view(h.sid, { presented: false, bodies: true, boundary: "latest" }), parent,
                "even a failed child preparation cannot mutate the parent")
            const entry = child.runtime.owner.sessions.get(sessionID)
            // Part 2: status() is an object; `released` no longer exists, so a valid owner is a live, current slot.
            const observed = { preparationError, status: child.core.drive.status().status, validOwner: !!entry?.policy,
                callback: callbackAfter.type === "synthetic" ? callbackAfter.text : null,
                liveRegionProducts: after.records.filter((record) => (record.meta as any)?.kind === "region" && !record.retired && !record.masked).length,
                policyRegionRevisions: entry?.policy ? Object.keys(entry.policy.manage.regionRevisions).length : null,
                stats: entry?.ownerState.stats ?? null }
            t.diagnostic(JSON.stringify({ copiedRecord: copied.id, before: managedText, after: observed }))
            // Collect facts before this normal gate: present-source diagnostics and parent/raw
            // safety remain observable independently of successful child enrollment.
            assert.deepEqual(observed, { preparationError: null, status: "active", validOwner: true, callback: rawText,
                liveRegionProducts: 0, policyRegionRevisions: 0, stats: (before.state as any).blob.stats })
        } finally { await child?.close(); await h.close() }
    })

    async function orphanChild(suffix: string, existing?: Awaited<ReturnType<typeof regionScene>>, placeholders = true) {
        const scene = existing ?? await regionScene()
        scene.h.core.drive.reopen(scene.launch as Parameters<typeof scene.h.core.drive.reopen>[0])
        const sessionID = `ses_v6_orphan_${suffix}` as typeof scene.h.sid
        const fork = scene.h.core.drive.fork({ sessionID, eventID: `evt_v6_orphan_${suffix}`,
            through: scene.h.core.drive.snapshot().clock })
        const callbackID = fork.event.rows.find(([source]) => source === scene.callback)![1]
        const child = await createA3Fixture({ sessionID, snapshot: structuredClone(fork.snapshot), carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) { config.contextAwareness.thresholds.managementPhase = 1
                config.contextAwareness.accumulationInterval.optimize = 10000000
                config.tools.settings.appliedCallPlaceholders = placeholders } })
        // This fixture-owned object's writable method is the fault-injection seam;
        // keep the public commit signature rather than weakening callback types.
        const commitTarget = child.context as { commit: typeof child.context.commit }
        return { ...scene, child, commitTarget, callbackID, fork,
            close: async () => { await child.close(); await scene.h.close() } }
    }

    it("R83 non-stale refusal still enrolls with a frozen foreign product, then retries on the next load", async () => {
        const scene = await orphanChild("refusal")
        try {
            const { child, callbackID, rawText, managedText } = scene
            const commit = child.context.commit, attempts: any[] = []
            scene.commitTarget.commit = async (session, input) => {
                if (isForkRegionRestoration(input.delta)) {
                    attempts.push(input)
                    if (attempts.length === 1) return { ok: false, rejected: [{ code: "schema" }] }
                }
                return commit(session, input)
            }
            await assert.doesNotReject(() => child.prepare("msg_v6_refused_first"),
                "a non-stale retirement refusal cannot refuse enrollment")
            assert.equal(attempts.length, 1, "a refusal is not retried in the same preparation")
            assert.ok(child.entry().policy)
            assert.deepEqual(child.state().manage.regionRevisions, {})
            assert.deepEqual(child.state().manage.regionEvidence, {})
            const read = await readPolicyView(child.context, child.sid, child.entry(), child.config, child.toolContext.logger)
            assert.equal(read.messages.find((message) => message.info.id === callbackID)?.parts
                .filter((part) => part.type === "text").map((part) => part.text).join(""), managedText)
            assert.ok(child.logs.some((entry) => entry.level === "debug" && /frozen foreign product/.test(entry.message)))
            await child.prepare("msg_v6_refused_second")
            assert.equal(attempts.length, 2)
            const shown = await child.core.domain.bodies(child.sid, [callbackID], { presented: true, boundary: "latest" })
            assert.equal(shown[0].type === "synthetic" && shown[0].text, rawText)
            const count = attempts.length
            await child.prepare("msg_v6_refused_third")
            assert.equal(attempts.length, count, "retired records are not retired again")
        } finally { await scene.close() }
    })

    it("R83 stale-base gets exactly one fresh rebase before child installation", async () => {
        const scene = await orphanChild("stale")
        try {
            const { child, callbackID, rawText } = scene
            const commit = child.context.commit, bases: number[] = []
            scene.commitTarget.commit = async (session, input) => {
                if (isForkRegionRestoration(input.delta)) {
                    bases.push(input.base)
                    if (bases.length === 1) {
                        const concurrent = await child.core.domain.commit(session, {
                            base: input.base, author: { kind: "preparation" }, records: [],
                        })
                        assert.ok(concurrent.ok)
                    }
                }
                return commit(session, input)
            }
            await child.prepare("msg_v6_stale_first")
            assert.equal(bases.length, 2)
            assert.ok(bases[1] > bases[0])
            const shown = await child.core.domain.bodies(child.sid, [callbackID], { presented: true, boundary: "latest" })
            assert.equal(shown[0].type === "synthetic" && shown[0].text, rawText)
            assert.ok(child.entry().policy)
        } finally { await scene.close() }
    })

    it("R83 a fork of a refused child self-heals without its parent's transient metadata", async () => {
        const scene = await orphanChild("fork_again")
        let grandchild: Awaited<ReturnType<typeof createA3Fixture>> | undefined
        try {
            const { child, callbackID, rawText } = scene
            const commit = child.context.commit
            scene.commitTarget.commit = async (session, input) => isForkRegionRestoration(input.delta)
                ? { ok: false, rejected: [{ code: "schema" }] } : commit(session, input)
            await child.prepare("msg_v6_frozen_parent")
            const sessionID = "ses_v6_orphan_grandchild" as typeof child.sid
            const next = child.core.drive.fork({ sessionID, eventID: "evt_v6_orphan_grandchild",
                through: child.core.drive.snapshot().clock })
            const target = next.event.rows.find(([source]) => source === callbackID)![1]
            grandchild = await createA3Fixture({ sessionID, snapshot: structuredClone(next.snapshot), carrier: "allow",
                model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
            await grandchild.prepare("msg_v6_grandchild_first")
            const shown = await grandchild.core.domain.bodies(sessionID, [target], { presented: true, boundary: "latest" })
            assert.equal(shown[0].type === "synthetic" && shown[0].text, rawText)
            assert.ok(grandchild.entry().policy)
            assert.deepEqual(grandchild.state().manage.regionRevisions, {})
        } finally { await grandchild?.close(); await scene.close() }
    })

    it("R83 exhausted stale rebase still enrolls frozen and retries at the next preparation", async () => {
        const scene = await orphanChild("twice_stale")
        try {
            const { child, callbackID, managedText, rawText } = scene
            const commit = child.context.commit
            let race = true, attempts = 0
            scene.commitTarget.commit = async (session, input) => {
                if (isForkRegionRestoration(input.delta)) {
                    attempts++
                    if (race) assert.ok((await child.core.domain.commit(session, {
                        base: input.base, author: { kind: "preparation" }, records: [],
                    })).ok)
                }
                return commit(session, input)
            }
            await child.prepare("msg_v6_twice_stale_first")
            assert.equal(attempts, 2, "R62 permits one rebase, not a retry loop")
            assert.ok(child.entry().policy)
            assert.deepEqual(child.state().manage.regionEvidence, {})
            const frozen = await child.core.domain.bodies(child.sid, [callbackID], { presented: true, boundary: "latest" })
            assert.equal(frozen[0].type === "synthetic" && frozen[0].text, managedText)
            race = false
            await child.prepare("msg_v6_twice_stale_second")
            assert.equal(attempts, 3)
            const restored = await child.core.domain.bodies(child.sid, [callbackID], { presented: true, boundary: "latest" })
            assert.equal(restored[0].type === "synthetic" && restored[0].text, rawText)
        } finally { await scene.close() }
    })

    it("R83 recovery also runs when CP077 placeholders are disabled", async () => {
        const scene = await orphanChild("placeholders_off", undefined, false)
        try {
            const { child, callbackID, rawText } = scene
            await child.prepare("msg_v6_placeholders_off_first")
            assert.ok(child.entry().policy)
            assert.equal(child.commits.filter((input) => isForkRegionRestoration(input.delta)).length, 1)
            const shown = await child.core.domain.bodies(child.sid, [callbackID], { presented: true, boundary: "latest" })
            assert.equal(shown[0].type === "synthetic" && shown[0].text, rawText)
        } finally { await scene.close() }
    })

    it("R83 owner restoration is R56 growth until an actual bound child reading includes its revision", async () => {
        const scene = await orphanChild("accounting")
        try {
            const { child, callbackID } = scene
            const commit = child.context.commit
            let refuse = true
            scene.commitTarget.commit = async (session, input) => isForkRegionRestoration(input.delta) && refuse
                ? { ok: false, rejected: [{ code: "schema" }] } : commit(session, input)
            await child.prepare("msg_v6_bound_before")
            await child.complete("msg_v6_bound_before", 10000)
            const before = await child.reading()
            assert.ok(before?.revision !== undefined && before.seq > child.core.drive.snapshot().fork!.through)
            refuse = false
            await child.prepare("msg_v6_bound_after")
            const authority = child.entry().accounting!, pending = pendingRestorations(authority, before)
            assert.equal(pending.length, 1)
            assert.deepEqual(pending[0].targets, [{ messageID: callbackID, field: "text" }])
            assert.ok(pending[0].revision > before.revision)
            const frame = child.services.accounting.getFrame(child.sid)!
            const text = frame.view.messages.find((message) => message.info.id === callbackID)?.parts
                .find((part) => part.type === "text")?.text
            assert.ok(text)
            assert.equal(text, scene.rawText, "the restored Core source field excludes its separately appended label part")
            const debt = restorationPricer({ facts: authority, pending, reading: before, counter: frame.counter, covered: null })(frame.view.messages)
            assert.equal(debt, frame.counter.count(text))
            assert.ok(debt > 0)
            await child.complete("msg_v6_bound_after", 10000)
            const included = await child.reading()
            assert.ok(included?.revision !== undefined && included.revision >= pending[0].revision)
            await child.prepare("msg_v6_bound_included")
            assert.deepEqual(pendingRestorations(child.entry().accounting!, included), [])
            assert.ok(child.commits.some((input) => input.delta === FORK_REGION_RESTORATION))
        } finally { await scene.close() }
    })

    it("R83 retires masked region predecessors and withholding together, so no older product unmasks", async () => {
        const parent = await regionScene(true, 2)
        let scene: Awaited<ReturnType<typeof orphanChild>> | undefined
        try {
            const before = await parent.h.core.domain.view(parent.h.sid, { presented: false, bodies: true, boundary: "latest" })
            const regions = before.records.filter((entry) => (entry.meta as any)?.kind === "region" && !entry.retired)
            assert.equal(regions.length, 2, "both products were authored by actual distill/execute")
            assert.ok(regions.some((entry) => entry.masked), "the fixture contains a genuinely masked predecessor")
            // Declared Core withholding input (not a floor-selector witness). Its
            // old metadata shape exercises compatibility and the independent lifetime.
            const held = await parent.h.core.domain.commit(parent.h.sid, { base: before.revision,
                author: { kind: "preparation" }, records: [{ id: "v6_older_withholding", kind: "replace", field: "text",
                    target: { messageID: parent.callback as any }, value: parent.rawText.replace("original region body", "withheld body"),
                    recoverable: true, meta: { v: 2, kind: "withholding", tier: "storage-only", withheldTokens: 20, counter: "chars" } }],
                supersede: [{ by: "v6_older_withholding", ids: regions.map((entry) => entry.id) }] })
            assert.ok(held.ok, JSON.stringify(held))
            scene = await orphanChild("all_siblings", parent)
            const source = structuredClone(await parent.h.core.domain.view(parent.h.sid, { presented: false, bodies: true, boundary: "latest" }))
            const { child, callbackID, rawText } = scene
            const copied = await child.core.domain.view(child.sid, { presented: false, bodies: true, boundary: "latest" })
            const ids = copied.records.filter((entry) => !entry.retired &&
                ["region", "withholding"].includes(String((entry.meta as any)?.kind))).map((entry) => entry.id)
            assert.equal(ids.length, 3)
            await child.prepare("msg_v6_siblings_first")
            const writes = child.commits.filter((input) => isForkRegionRestoration(input.delta))
            assert.equal(writes.length, 1)
            assert.deepEqual(new Set(writes[0].retire), new Set(ids))
            const after = await child.core.domain.view(child.sid, { presented: false, bodies: true, boundary: "latest" })
            assert.ok(ids.every((id) => after.records.find((entry) => entry.id === id)?.retired))
            const shown = await child.core.domain.bodies(child.sid, [callbackID], { presented: true, boundary: "latest" })
            assert.equal(shown[0].type === "synthetic" && shown[0].text, rawText)
            assert.deepEqual(await parent.h.core.domain.view(parent.h.sid, { presented: false, bodies: true, boundary: "latest" }), source)
        } finally { if (scene) await scene.close(); else await parent.h.close() }
    })

    it("a source with no region records reconstructs the explicit empty pair", async () => {
        const { h } = await regionScene(false)
        try {
            const sessionID = "ses_v6_empty_regions" as typeof h.sid
            const fork = h.core.drive.fork({ sessionID, eventID: "evt_v6_empty", through: h.core.drive.snapshot().clock })
            const core = createFake([], { sessionID, snapshot: fork.snapshot }), entry = readerState(sessionID)
            await readPolicyView(core.domain, sessionID, entry, h.config, h.toolContext.logger)
            assert.deepEqual(entry.policy!.manage.regionEvidence, {})
            assert.deepEqual(entry.policy!.manage.regionRevisions, {})
            assert.ok(Object.hasOwn(entry.policy!.manage, "regionEvidence") && Object.hasOwn(entry.policy!.manage, "regionRevisions"))
        } finally { await h.close() }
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
        await restoreFromPersistence(restoredEmpty, emptyId, noopLogger, [])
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
        await restoreFromPersistence(restoredFull, fullId, noopLogger, g.messages)
        assert.equal(restoredFull.regionReconciliationPending, true)
    })
})
