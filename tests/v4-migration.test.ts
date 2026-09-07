import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { legacyV3MigrationState } from "./output-authority-fixtures.js"
import * as fs from "fs/promises"
import { join } from "path"
import { tmpdir } from "os"

/**
 * CP-038 §15 step 8 / §16 / §4.12 — the v3→v4 persisted-state unit.
 *
 * STORAGE_BASE is computed at module-eval from XDG_DATA_HOME, so storage is pointed at an
 * isolated temp dir and every ICM module is dynamic-imported in `before`.
 */

const TEST_XDG = join(tmpdir(), `icm-v4mig-${process.pid}-${Date.now()}`)
const ICM_DIR = join(TEST_XDG, "opencode", "storage", "plugin", "icm")

import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"

let loadSessionState: any
let restoreFromPersistence: any
let createSessionState: any
let snapshotPersistedSessionState: any
let migratePersistedStateToV4: any
let migrateOutputRevisions: any
let PersistedStateError: any
let PERSISTED_VERSION: number
let V4_CONVERSION_VERSION: number
let RESET_SEMANTICS_VERSION: number
let validatePersistedV4: any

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
    ;({
        loadSessionState,
        snapshotPersistedSessionState,
        PERSISTED_VERSION,
        RESET_SEMANTICS_VERSION,
    } = await import("../lib/state/persistence.js"))
    ;({ restoreFromPersistence, createSessionState } = await import("../lib/state/state.js"))
    ;({
        migratePersistedStateToV4,
        migrateOutputRevisions,
        PersistedStateError,
        V4_CONVERSION_VERSION,
        validatePersistedV4,
    } = await import("../lib/state/migration.js"))
})

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

/** A v3-shaped sidecar. `persistedVersion` is settable so future-version cases can reuse it. */
async function writeSidecar(sessionId: string, extra: Record<string, unknown>): Promise<void> {
    await fs.writeFile(
        join(ICM_DIR, `${sessionId}.json`),
        JSON.stringify({
            manage: { toolIds: [], messageIds: [] },
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            compressSummaries: [],
            lastUpdated: new Date().toISOString(),
            ...extra,
        }),
        "utf-8",
    )
}

const block = (blockId: number, anchorMessageId: string) => ({
    blockId,
    anchorMessageId,
    summary: `[Compressed conversation b${blockId}] body`,
})

async function restored(sessionId: string, extra: Record<string, unknown>): Promise<any> {
    await writeSidecar(sessionId, extra)
    const state = createSessionState()
    state.sessionId = sessionId
    assert.ok(await restoreFromPersistence(state, sessionId, noopLogger, migrationRaw()))
    return state
}

function migrationRaw() {
    return [
        ...["a1", "a2", "a3"].map((id, index) => ({ info: { id, role: "assistant", time: { created: index + 1 } }, parts: [{ id: `p-${id}`, type: "text", text: "original summary anchor" }] })),
        { info: { id: "m1", role: "assistant", time: { created: 1000 } }, parts: [{ id: "p-x", type: "tool", tool: "read", callID: "call-x", state: { status: "completed", input: {}, output: "original x" } }] },
    ]
}

// ================================================================
// The one-unit invariant — the whole reason this lane ships together
// ================================================================
describe("CP-038 §16 — version bump and conversion are ONE unit", () => {
    it("a v3 restore installs only a fully converted current envelope, never a partially stamped graph", async () => {
        // THE TRAP: stamping v4 here makes the NEXT load read an empty journal and empty
        // floor as authoritative under §4.12 ("never remigrate from stale flat fields"),
        // permanently discarding the legacy floor and every legacy block.
        const state = await restored("unit-pending", {
            manage: { toolIds: [], messageIds: ["m-gone-1", "m-gone-2"] },
            compressSummaries: [block(1, "a1")],
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false, "atomic conversion completes before installation")

        const snap = snapshotPersistedSessionState(state)
        // CP-036 §8.1 — the pending stamp is anchored to the CONVERSION version, not to "one
        // below current". `PERSISTED_VERSION - 1` was correct only while current was 4; at 5 it
        // yields 4, which would have a still-unconverted file claim the v4 conversion had
        // COMPLETED. This assertion is what caught that, so it is expressed the corrected way.
        assert.equal(
            snap.persistedVersion,
            PERSISTED_VERSION,
            "only the fully converted graph claims current currency",
        )
        assert.equal(snap.graph.records.length, 1)
        assert.deepEqual(snap.graph.legacyCompressedMessageIds, ["m-gone-1", "m-gone-2"])
        assert.equal(snap.graph.nextCompressBlockId, 2)
        assert.deepEqual(snap.graph.outputs.revisions, {})
        assert.deepEqual(
            Object.hasOwn(state, "pendingLegacyManageMessageIds"),
            false,
            "completed conversion retires the flat migration carrier",
        )
    })

    it("POSITIVE CONTROL: after conversion the same state stamps v4 and carries the fields", async () => {
        // Without this the assertions above could pass merely because the fields stopped
        // being written at all.
        const state = await restored("unit-converted", {
            manage: { toolIds: [], messageIds: ["m-gone-1"] },
            compressSummaries: [block(1, "a1")],
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)

        const snap = snapshotPersistedSessionState(state)
        assert.equal(snap.persistedVersion, PERSISTED_VERSION)
        // The ABSOLUTE number belongs to whichever CP last bumped it (CP-038 took it to 4,
        // CP-036 to 5), so pinning a literal here made this test restate someone else's
        // increment. What this test is actually the subject of is that the v3->v4 CONVERSION is
        // reflected in the stamp — which is true at 4 and at every version above it.
        assert.ok(
            snap.persistedVersion >= V4_CONVERSION_VERSION,
            "the completed conversion must be reflected in the stamp",
        )
        assert.equal(snap.graph.records.length, 1)
        assert.deepEqual(snap.graph.legacyCompressedMessageIds, ["m-gone-1"])
        assert.equal(snap.graph.nextCompressBlockId, 2)
        assert.deepEqual(snap.graph.outputs.revisions, {})
    })
})

// ================================================================
// §16 steps 1-4 — the compression half
// ================================================================
describe("CP-038 §16 — compression journal, floor and high-water", () => {
    it("seeds the floor from v3 manage.messageIds, stable-unique, keeping missing IDs", async () => {
        const state = await restored("mig-floor", {
            // A compressed-away message is precisely the thing no longer present in raw, so
            // "currently missing" must be PRESERVED rather than pruned (§16 step 2).
            manage: { toolIds: [], messageIds: ["m3", "m1", "m3", "m2"] },
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)
        assert.deepEqual(
            state.outputAuthority.legacyCompressedMessageIds,
            ["m3", "m1", "m2"],
            "duplicates removed, first-seen order stable",
        )
        assert.equal(Object.hasOwn(state, "pendingLegacyManageMessageIds"), false, "successful conversion leaves no live carrier")
        assert.equal(Object.hasOwn(state.manage, "messageIds"), false, "legacy bytes never become live authority")
    })

    it("converts each active block to a SEALED legacy-unanchored record", async () => {
        const state = await restored("mig-blocks", {
            manage: { toolIds: [], messageIds: ["m9"] },
            compressSummaries: [block(1, "a1"), block(4, "a2")],
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)

        assert.equal(state.outputAuthority.records.length, 2)
        for (const record of state.outputAuthority.records) {
            assert.equal(record.kind, "legacy-compress")
            assert.equal(record.commit.kind, "legacy-unanchored", "no boundary inferred from anchor")
            assert.equal(record.originProof.kind, "legacy-migration")
            // F-22 seal-at-adoption: the in-memory bridge emits "", and an unsealed record
            // would fail §4.12's load validation on the very next start.
            assert.notEqual(record.originProof.originMigrationFingerprint, "")
            assert.notEqual(record.recordIntegrityFingerprint, "")
            assert.deepEqual(record.forkLineage, [])
        }
    })

    it("seeds the high-water above every block ever allocated (step 4)", async () => {
        const state = await restored("mig-highwater", {
            compressSummaries: [block(1, "a1"), block(7, "a2"), block(3, "a3")],
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)
        assert.equal(state.outputAuthority.nextCompressBlockId, 8)
    })

    it("refuses malformed flat conversion input at decode rather than silently dropping it", async () => {
        await writeSidecar("mig-bad-floor", {
            manage: { toolIds: [], messageIds: ["m1", 42] },
        })
        // CP-ctx-051 §7.5 moves this gate before partial installation: a floor silently
        // missing an entry would resurrect that message.
        await assert.rejects(
            () => loadSessionState("mig-bad-floor", noopLogger, migrationRaw()),
            (error: any) => error instanceof PersistedStateError,
        )
    })
})

// ================================================================
// CJ-2 restart bridge — BOTH terms of max(persisted, maxActive+1)
// ================================================================
describe("CP-038 CJ-2 — the restart bridge is a floor, and both terms are load-bearing", () => {
    it("the PERSISTED counter wins when it is above the active blocks", async () => {
        // The CJ-2 trap: b1..b4 were allocated, then consumed or undone, so only b1 is
        // active. `max(active)+1` would hand b2 back for reuse — the exact inversion §2.15
        // records as a defect.
        const state = await restored("bridge-persisted", {
            persistedVersion: 4,
            compressSummaries: [block(1, "a1")],
            compressJournal: [],
            legacyCompressedMessageIds: [],
            nextCompressBlockId: 5,
        })
        assert.equal(state.outputAuthority.nextCompressBlockId, 5, "a retired block's ID is never reused")
    })

    it("the ACTIVE blocks win when no counter was persisted (a pre-v4 file)", async () => {
        const state = await restored("bridge-active", {
            compressSummaries: [block(1, "a1"), block(2, "a2")],
        })
        assert.equal(state.outputAuthority.nextCompressBlockId, 3, "no persisted counter → seed from blocks")
    })
})

// ================================================================
// §4.12 — a valid v4 field is authority, even when empty
// ================================================================
describe("CP-ctx-051 A2 — unmarked v4 authority conversion", () => {
    it("conservatively unions orphan flat input into an empty v4 floor", async () => {
        const state = await restored("v4-empty", {
            persistedVersion: 4,
            // Stale flat fields a remigration would wrongly harvest.
            manage: { toolIds: [], messageIds: ["stale-1", "stale-2"] },
            compressJournal: [],
            legacyCompressedMessageIds: [],
            nextCompressBlockId: 1,
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false, "no conversion is armed")
        assert.deepEqual(
            state.outputAuthority.legacyCompressedMessageIds,
            ["stale-1", "stale-2"],
            "unmarked v4 is conversion input until the journal marker is written",
        )
        assert.deepEqual(state.outputAuthority.records, [])
    })
})

// ================================================================
// §4.12 row 4 — malformed / future aborts, and does NOT return empty
// ================================================================
describe("CP-038 §4.12 — a refused sidecar fails closed", () => {
    it("POSITIVE CONTROL: a well-formed v4 file loads", async () => {
        // Without this, every rejection below could pass because loading broke outright.
        await writeSidecar("failclosed-ok", {
            persistedVersion: 4,
            compressJournal: [],
            legacyCompressedMessageIds: ["m1"],
            nextCompressBlockId: 3,
        })
        const loaded = await loadSessionState("failclosed-ok", noopLogger, migrationRaw())
        assert.ok(loaded, "a valid v4 sidecar is readable")
        assert.deepEqual(loaded.graph.legacyCompressedMessageIds, ["m1"])
    })

    it("a file from a NEWER ICM throws rather than loading as empty", async () => {
        await writeSidecar("failclosed-future", { persistedVersion: PERSISTED_VERSION + 1 })
        await assert.rejects(
            () => loadSessionState("failclosed-future", noopLogger, migrationRaw()),
            (error: any) => error instanceof PersistedStateError,
        )
    })

    it("a malformed v4 journal throws rather than loading as empty", async () => {
        await writeSidecar("failclosed-malformed", {
            persistedVersion: 4,
            compressJournal: [{ kind: "exact-compress" }], // no block id, anchor, proof…
        })
        await assert.rejects(
            () => loadSessionState("failclosed-malformed", noopLogger, migrationRaw()),
            (error: any) => error instanceof PersistedStateError,
        )
    })

    it("POSITIVE CONTROL: a well-formed inherited-reading cutoff round-trips", async () => {
        // Without this, the rejections below could pass because the key is never read at all.
        await writeSidecar("cutoff-ok", {
            persistedVersion: 4,
            contextAwareness: { usableCapacity: null, activated: false, criticalActive: false, managementPhaseActive: false, inheritedReadingCutoff: 200 },
        })
        const loaded = await loadSessionState("cutoff-ok", noopLogger, migrationRaw())
        assert.equal(loaded?.session.contextAwareness?.inheritedReadingCutoff, 200)
    })

    for (const [label, value] of [
        ["null", null],
        ["a string", "200"],
        ["negative", -1],
        ["non-finite", Number.POSITIVE_INFINITY],
    ] as Array<[string, unknown]>) {
        it(`a malformed inherited-reading cutoff (${label}) is REFUSED, not treated as absent`, async () => {
            // §9.4 F2 — PRESENCE IS EVIDENCE. This key exists only when a reduced-carry fork
            // determined the correction was owed, so degrading malformed presence to ordinary
            // absence silently selects the under-projecting branch: measured 4,030 against
            // 40,001 tokens of restored source, where a valid cutoff gives 44,035.
            //
            // `negative` is part of the defect rather than an extra: a host creation timestamp
            // is never negative, and a negative compares as older than every real reading —
            // disabling the very correction it was written to carry. It was ACCEPTED before.
            await writeSidecar(`cutoff-bad-${label.replace(/\s/g, "-")}`, {
                persistedVersion: 4,
                contextAwareness: { usableCapacity: null, activated: false, criticalActive: false, managementPhaseActive: false, inheritedReadingCutoff: value },
            })
            await assert.rejects(
                () => loadSessionState(`cutoff-bad-${label.replace(/\s/g, "-")}`, noopLogger),
                (error: any) => error instanceof PersistedStateError,
            )
        })
    }

    it("an UNSEALED legacy record is refused (empty proof is not 'nothing to verify')", async () => {
        await writeSidecar("failclosed-unsealed", {
            persistedVersion: 4,
            compressJournal: [
                {
                    kind: "legacy-compress",
                    createdBlockId: 1,
                    anchorMessageId: "a1",
                    storedSummary: "body",
                    commit: { kind: "legacy-unanchored" },
                    originProof: { kind: "legacy-migration", originMigrationFingerprint: "" },
                    forkLineage: [],
                    recordIntegrityFingerprint: "x",
                },
            ],
            nextCompressBlockId: 2,
        })
        await assert.rejects(
            () => loadSessionState("failclosed-unsealed", noopLogger),
            (error: any) => error instanceof PersistedStateError,
        )
    })

    it("restore marks the session unreadable instead of continuing from empty", async () => {
        await writeSidecar("failclosed-restore", { persistedVersion: PERSISTED_VERSION + 1 })
        const state = createSessionState()
        state.sessionId = "failclosed-restore"
        const result = await restoreFromPersistence(state, "failclosed-restore", noopLogger)
        assert.equal(result, null)
        assert.ok(state.persistedStateUnreadable, "the refusal is recorded for the transform")
        assert.match(state.persistedStateUnreadable, /restore the verified backup/i)
    })
})

// ================================================================
// §16 form-aware OUTPUT table (B4 / certification B2)
// ================================================================
describe("CP-038 §16 — form-aware output migration", () => {
    const toolPart = (
        callID: string,
        tool: string,
        status: "completed" | "error" | "running",
    ) => ({
        type: "tool",
        callID,
        tool,
        state: { status, output: "raw output", input: { questions: ["q?"] } },
    })

    /**
     * ONE message carrying every row. The rows asserting "no revision" would all pass
     * vacuously if the fixture were skipped wholesale (the migration's explicit v3 flat input
     * excludes every message in its omit floor), so the positive rows in the same message are the control
     * that calibrates them.
     */
    function migrateRows(parts: any[], opts: { marked?: string[]; replaced?: [string, string][] }) {
        const state = legacyV3MigrationState(opts)
        // `replaced` is independent of `marked` (a call can be replaced without being marked,
        // or vice versa — the assertions below rely on that independence), so each replaced
        // entry is seeded with `managed: false` rather than through the paired default, which
        // would incorrectly add every replaced callID to `manage.toolIds` too.
        const messages = [{ info: { id: "m1", role: "assistant", time: { created: 1000 } }, parts }]
        return migrateOutputRevisions(state, messages)
    }

    it("maps every v3 state to the representation v3 actually rendered", () => {
        const revisions = migrateRows(
            [
                toolPart("ord-distilled", "read", "completed"),
                toolPart("ord-pruned", "read", "completed"),
                toolPart("ord-untouched", "read", "completed"),
                toolPart("q-scrubbed", "question", "completed"),
                toolPart("q-raw", "question", "completed"),
                toolPart("q-pruned", "question", "completed"),
                toolPart("edit-removed", "edit", "completed"),
                toolPart("write-opaque", "write", "completed"),
                toolPart("err-marked", "read", "error"),
                toolPart("err-unmarked", "read", "error"),
                toolPart("nonterminal", "read", "running"),
            ],
            {
                marked: ["ord-pruned", "q-scrubbed", "q-pruned", "edit-removed", "err-marked"],
                replaced: [
                    ["ord-distilled", "distilled text"],
                    ["q-scrubbed", "q text"],
                    ["q-raw", "q text"],
                    ["write-opaque", "write text"],
                    // Stale replacements on ERROR parts were invisible in v3 (replacement
                    // application required completed status) and must not become visible.
                    ["err-marked", "stale"],
                    ["err-unmarked", "stale"],
                ],
            },
        )

        const rep = (callID: string) => revisions[callID]?.[0]?.representation

        // Ordinary completed.
        assert.deepEqual(rep("ord-distilled"), { kind: "extract-distill", text: "distilled text" })
        assert.deepEqual(rep("ord-pruned"), { kind: "prune" })
        assert.equal(rep("ord-untouched"), undefined)

        // Question completed — BOTH v3 byte-states preserved (B4).
        assert.deepEqual(rep("q-scrubbed"), {
            kind: "legacy-opaque",
            form: "question",
            text: "q text",
            questionInput: "scrubbed",
        })
        assert.deepEqual(rep("q-raw"), {
            kind: "legacy-opaque",
            form: "question",
            text: "q text",
            questionInput: "raw",
        })
        assert.deepEqual(rep("q-pruned"), { kind: "prune" })

        // edit/write: a MARK removed the whole part first, at any status, so it is a prune
        // baseline and never a visible replacement.
        assert.deepEqual(rep("edit-removed"), { kind: "prune" })
        assert.deepEqual(rep("write-opaque"), {
            kind: "legacy-opaque",
            form: "write",
            text: "write text",
        })

        // Error rows: NO legacy-opaque exists for any error status (DD-38).
        assert.deepEqual(rep("err-marked"), { kind: "prune" })
        assert.equal(rep("err-unmarked"), undefined, "the stale replacement stays invisible")

        assert.equal(rep("nonterminal"), undefined)
    })

    it("carries the parent as a legacy-message commit", () => {
        const revisions = migrateRows([toolPart("c1", "read", "completed")], { marked: ["c1"] })
        assert.deepEqual(revisions["c1"][0].commit, { kind: "legacy-message", messageId: "m1" })
        assert.equal(revisions["c1"][0].authoredKey, undefined, "a migrated baseline has none")
    })

    it("fabricates no revision for a withheld output", () => {
        const state = legacyV3MigrationState({ marked: ["c1"] })
        state.overflowWithheldCallIds.add("c1")
        const messages = [
            {
                info: { id: "m1", role: "assistant", time: { created: 1000 } },
                parts: [toolPart("c1", "read", "completed")],
            },
        ]
        // §16: withheld output keeps its own separate active appearance.
        assert.deepEqual(migrateOutputRevisions(state, messages), {})
    })
})

// ================================================================
// CP-036 §8.1 — the version-predicate separation.
//
// "Which conversion does this file still need?" and "is this file current?" are
// different questions. CP-038 answered both with `< PERSISTED_VERSION`, which was
// correct only while they coincided at v4. CP-036's bump to v5 separates them.
// These are the three seams that separation has to hold at.
// ================================================================
describe("CP-036 §8.1 — V4_CONVERSION_VERSION separates conversion from currency", () => {
    it("CONTROL: the two constants are actually distinct", () => {
        // If these ever coincide again, every seam below passes vacuously.
        assert.equal(V4_CONVERSION_VERSION, 4)
        assert.ok(
            PERSISTED_VERSION > V4_CONVERSION_VERSION,
            "coincident constants would make the seams below prove nothing",
        )
    })

    // --- SEAM 1: the arm site -------------------------------------------------
    it("SEAM 1: a v4 sidecar under the v5 build does NOT arm the v3->v4 conversion", async () => {
        const state = await restored("seam1-v4", {
            persistedVersion: V4_CONVERSION_VERSION,
            manage: { toolIds: [], messageIds: ["m-raw-1"] },
            legacyCompressedMessageIds: ["m-floor-authoritative"],
        })
        assert.equal(
            Object.hasOwn(state, "legacyPersistedMigrationPending"),
            false,
            "an already-converted file must not be re-converted by a later bump",
        )
    })

    it("SEAM 1 POSITIVE CONTROL: a genuinely pre-v4 sidecar still arms it", async () => {
        const state = await restored("seam1-v3", {
            persistedVersion: V4_CONVERSION_VERSION - 1,
            manage: { toolIds: [], messageIds: ["m-raw-1"] },
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)
        assert.deepEqual(state.outputAuthority.legacyCompressedMessageIds, ["m-raw-1"], "the old conversion actually ran before install")
    })

    // --- THE DATA-DESTRUCTION GUARD -------------------------------------------
    it("an unmarked v4 file preserves its fields while conservatively unioning flat residue", async () => {
        const state = await restored("guard-v4", {
            persistedVersion: V4_CONVERSION_VERSION,
            manage: {
                toolIds: [],
                messageIds: ["m-raw-1"],
                revisions: {
                    "call-x": [
                        {
                            representation: { kind: "prune" },
                            commit: { kind: "legacy-message", messageId: "m1" },
                        },
                    ],
                },
            },
            legacyCompressedMessageIds: ["m-floor-authoritative"],
            nextCompressBlockId: 7,
        })

        assert.deepEqual(
            state.outputAuthority.legacyCompressedMessageIds,
            ["m-floor-authoritative", "m-raw-1"],
            "A2 converts the unmarked authority without losing the prior durable floor",
        )
        assert.deepEqual(Object.keys(state.outputAuthority.outputs.revisions), ["call-x"], "revisions preserved")
        assert.equal(state.outputAuthority.nextCompressBlockId, 7, "block high-water preserved")
    })

    it("POSITIVE CONTROL: the same shape at v3 DOES convert, rebuilding the floor", async () => {
        // Same instrument, opposite required result. This is what makes the assertion above a
        // fact about the version predicate rather than about the fixture.
        const state = await restored("guard-v3", {
            persistedVersion: V4_CONVERSION_VERSION - 1,
            manage: { toolIds: [], messageIds: ["m-raw-1"] },
            legacyCompressedMessageIds: ["m-floor-authoritative"],
        })
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false, "migration is atomic before install")

        assert.deepEqual(
            state.outputAuthority.legacyCompressedMessageIds,
            ["m-raw-1"],
            "conversion rebuilds the floor - the exact overwrite the guard prevents at v4",
        )
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)
    })

    // --- SEAM 2: the validator gate -------------------------------------------
    it("SEAM 2: a MALFORMED v4 file is still validated under the v5 build", () => {
        assert.throws(
            () =>
                validatePersistedV4(
                    { persistedVersion: V4_CONVERSION_VERSION, compressJournal: "not-an-array" },
                    PERSISTED_VERSION,
                    "s",
                    "/tmp/s.json",
                ),
            (e: any) => e instanceof PersistedStateError,
            "a v4 file must not skip validation merely because the build is newer",
        )
    })

    it("SEAM 2 POSITIVE CONTROL: below the conversion version the validator returns early", () => {
        assert.doesNotThrow(() =>
            validatePersistedV4(
                { persistedVersion: V4_CONVERSION_VERSION - 1, compressJournal: "not-an-array" },
                PERSISTED_VERSION,
                "s",
                "/tmp/s.json",
            ),
        )
    })

    it("SEAM 2: a FUTURE version still fails closed", () => {
        assert.throws(
            () =>
                validatePersistedV4(
                    { persistedVersion: PERSISTED_VERSION + 1 },
                    PERSISTED_VERSION,
                    "s",
                    "/tmp/s.json",
                ),
            (e: any) => e instanceof PersistedStateError,
        )
    })

    // --- SEAM 3: CP-036's own reset-field rule --------------------------------
    //
    // CP-040 4e — THE FIXTURES BELOW NAME `RESET_SEMANTICS_VERSION`, NOT `PERSISTED_VERSION`.
    //
    // They formerly supplied `PERSISTED_VERSION` for "the repaired version" and
    // `V4_CONVERSION_VERSION` for "below" it. That is a STRUCTURAL PROXY standing in for a
    // semantic question — the same shape as the wave's other four — and it was sound only
    // while the two constants coincided at 5. Each test's own name says it tests the
    // *repaired-version* boundary; its fixture tested the *current* version.
    //
    // WHY IT MATTERS AT THE NEXT BUMP, which is the bump CP-040 owns. Take
    // `PERSISTED_VERSION` to 6 with `RESET_SEMANTICS_VERSION` correctly left at 5, and the
    // old fixtures probe 6 (above) and 4 (below). The boundary itself — 5, the version of
    // every already-written session on disk — is then tested in NEITHER direction, while
    // both tests stay green and appear to guard it.
    //
    // MEASURED, not argued (CP-040 4e, full suite 1918 tests):
    //   - `RESET_SEMANTICS_VERSION` 5 -> 6 fails 4 tests. The constant is pinned, but only
    //     RELATIONALLY: the fixtures derive from `PERSISTED_VERSION`, so the expectation
    //     moves together with the bug the moment the bump moves it.
    //   - Rewriting `state.ts`'s predicate to `>= PERSISTED_VERSION` — precisely the defect
    //     CP-036 §8.1 minted this constant to prevent, and whose earlier instance destroyed
    //     exact-compress records — fails NOTHING: 1917 pass, 0 fail. It is undetectable by
    //     construction while the constants are equal, and becomes silent reset-state loss in
    //     every existing session the instant they diverge.
    //
    // Keying the fixtures to the constant whose boundary they test is behaviour-identical
    // today (both are 5) and stays a real boundary test at every future bump. The sidecar
    // names are version-agnostic for the reason `fork.ts` records at its own version guard:
    // a version-naming string acquires staleness silently at every bump.
    it("CONTROL: the reset boundary is anchored, and coincidence is disclosed", () => {
        // ABSOLUTE, deliberately not derived from PERSISTED_VERSION: an expectation computed
        // from the constant under test tracks a bad edit instead of catching it.
        assert.equal(RESET_SEMANTICS_VERSION, 5, "the repaired-semantics boundary must not move with a version bump")
        if (PERSISTED_VERSION === RESET_SEMANTICS_VERSION) {
            // Not a failure — the honest statement of what the two SEAM 3 tests can prove
            // right now, mirroring this suite's V4_CONVERSION_VERSION control above.
            assert.ok(true, "constants coincide: SEAM 3 cannot yet discriminate a PERSISTED_VERSION substitution")
        } else {
            assert.ok(
                PERSISTED_VERSION > RESET_SEMANTICS_VERSION,
                "the repaired boundary may only ever sit at or below the current version",
            )
        }
    })

    it("SEAM 3: reset fields restore from a repaired-version snapshot", async () => {
        const state = await restored("seam3-repaired", {
            persistedVersion: RESET_SEMANTICS_VERSION,
            capacityManagementOccurred: true,
            resetNoticeShown: true,
        })
        assert.equal(state.capacityManagementOccurred, true)
        assert.equal(state.resetNoticeShown, true)
    })

    it("SEAM 3: below the repaired version they initialize false, never inferred", async () => {
        const state = await restored("seam3-prerepair", {
            persistedVersion: RESET_SEMANTICS_VERSION - 1,
            capacityManagementOccurred: true,
            resetNoticeShown: true,
            resetCount: 3,
        })
        assert.equal(
            state.capacityManagementOccurred,
            false,
            "pre-repair evidence carried the exit-time meaning and must not become authority",
        )
        assert.equal(state.resetNoticeShown, false)
        assert.equal(state.resetCount, 3, "resetCount still restores, as a mixed diagnostic")
    })

    it("SEAM 3 / R-16: an orphaned latch normalizes to false", async () => {
        // Same re-keying, same reason: this case needs a version at which the reset fields
        // are restorable AT ALL, or it proves normalization by accident of the version gate.
        const state = await restored("seam3-orphan", {
            persistedVersion: RESET_SEMANTICS_VERSION,
            capacityManagementOccurred: false,
            resetNoticeShown: true,
        })
        assert.equal(state.capacityManagementOccurred, false)
        assert.equal(
            state.resetNoticeShown,
            false,
            "the latch must not outlive its evidence - presence is not the test, value is",
        )
    })
})
