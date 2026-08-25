import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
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

let loadSessionState: any
let restoreFromPersistence: any
let createSessionState: any
let snapshotPersistedSessionState: any
let migratePersistedStateToV4: any
let migrateOutputRevisions: any
let PersistedStateError: any
let PERSISTED_VERSION: number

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
    ;({ loadSessionState, snapshotPersistedSessionState, PERSISTED_VERSION } = await import(
        "../lib/state/persistence.js"
    ))
    ;({ restoreFromPersistence, createSessionState } = await import("../lib/state/state.js"))
    ;({ migratePersistedStateToV4, migrateOutputRevisions, PersistedStateError } = await import(
        "../lib/state/migration.js"
    ))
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
    await restoreFromPersistence(state, sessionId, noopLogger)
    return state
}

// ================================================================
// The one-unit invariant — the whole reason this lane ships together
// ================================================================
describe("CP-038 §16 — version bump and conversion are ONE unit", () => {
    it("a restored-but-unconverted v3 file is NOT stamped v4, and carries no v4 fields", async () => {
        // THE TRAP: stamping v4 here makes the NEXT load read an empty journal and empty
        // floor as authoritative under §4.12 ("never remigrate from stale flat fields"),
        // permanently discarding the legacy floor and every legacy block.
        const state = await restored("unit-pending", {
            manage: { toolIds: [], messageIds: ["m-gone-1", "m-gone-2"] },
            compressSummaries: [block(1, "a1")],
        })
        assert.equal(state.legacyPersistedMigrationPending, true, "conversion is armed")

        const snap = snapshotPersistedSessionState(state)
        assert.equal(snap.persistedVersion, PERSISTED_VERSION - 1, "must not claim v4 yet")
        assert.equal(snap.compressJournal, undefined)
        assert.equal(snap.legacyCompressedMessageIds, undefined)
        assert.equal(snap.nextCompressBlockId, undefined)
        assert.equal(snap.manage.revisions, undefined)
    })

    it("POSITIVE CONTROL: after conversion the same state stamps v4 and carries the fields", async () => {
        // Without this the assertions above could pass merely because the fields stopped
        // being written at all.
        const state = await restored("unit-converted", {
            manage: { toolIds: [], messageIds: ["m-gone-1"] },
            compressSummaries: [block(1, "a1")],
        })
        migratePersistedStateToV4(state, [], noopLogger)

        const snap = snapshotPersistedSessionState(state)
        assert.equal(snap.persistedVersion, PERSISTED_VERSION)
        assert.equal(snap.persistedVersion, 4, "this CP's increment, pinned where it is the subject")
        assert.equal(snap.compressJournal?.length, 1)
        assert.deepEqual(snap.legacyCompressedMessageIds, ["m-gone-1"])
        assert.equal(snap.nextCompressBlockId, 2)
        assert.deepEqual(snap.manage.revisions, {})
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
        migratePersistedStateToV4(state, [], noopLogger)
        assert.deepEqual(
            state.legacyCompressedMessageIds,
            ["m3", "m1", "m2"],
            "duplicates removed, first-seen order stable",
        )
    })

    it("converts each active block to a SEALED legacy-unanchored record", async () => {
        const state = await restored("mig-blocks", {
            manage: { toolIds: [], messageIds: ["m9"] },
            compressSummaries: [block(1, "a1"), block(4, "a2")],
        })
        migratePersistedStateToV4(state, [], noopLogger)

        assert.equal(state.compressJournal.length, 2)
        for (const record of state.compressJournal) {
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
        migratePersistedStateToV4(state, [], noopLogger)
        assert.equal(state.nextCompressBlockId, 8)
    })

    it("aborts rather than silently dropping a malformed floor entry", async () => {
        const state = await restored("mig-bad-floor", {
            manage: { toolIds: [], messageIds: ["m1", 42] },
        })
        // A floor silently missing an entry resurrects that message.
        assert.throws(() => migratePersistedStateToV4(state, [], noopLogger), /non-string message ID/)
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
        assert.equal(state.nextCompressBlockId, 5, "a retired block's ID is never reused")
    })

    it("the ACTIVE blocks win when no counter was persisted (a pre-v4 file)", async () => {
        const state = await restored("bridge-active", {
            compressSummaries: [block(1, "a1"), block(2, "a2")],
        })
        assert.equal(state.nextCompressBlockId, 3, "no persisted counter → seed from blocks")
    })
})

// ================================================================
// §4.12 — a valid v4 field is authority, even when empty
// ================================================================
describe("CP-038 §4.12 — never remigrate a valid v4 file", () => {
    it("an empty v4 journal and floor are NOT re-seeded from stale flat fields", async () => {
        const state = await restored("v4-empty", {
            persistedVersion: 4,
            // Stale flat fields a remigration would wrongly harvest.
            manage: { toolIds: [], messageIds: ["stale-1", "stale-2"] },
            compressJournal: [],
            legacyCompressedMessageIds: [],
            nextCompressBlockId: 1,
        })
        assert.equal(state.legacyPersistedMigrationPending, false, "no conversion is armed")
        assert.deepEqual(state.legacyCompressedMessageIds, [], "empty v4 floor is authoritative")
        assert.deepEqual(state.compressJournal, [])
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
        const loaded = await loadSessionState("failclosed-ok", noopLogger)
        assert.ok(loaded, "a valid v4 sidecar is readable")
        assert.deepEqual(loaded.legacyCompressedMessageIds, ["m1"])
    })

    it("a file from a NEWER ICM throws rather than loading as empty", async () => {
        await writeSidecar("failclosed-future", { persistedVersion: PERSISTED_VERSION + 1 })
        await assert.rejects(
            () => loadSessionState("failclosed-future", noopLogger),
            (error: any) => error instanceof PersistedStateError,
        )
    })

    it("a malformed v4 journal throws rather than loading as empty", async () => {
        await writeSidecar("failclosed-malformed", {
            persistedVersion: 4,
            compressJournal: [{ kind: "exact-compress" }], // no block id, anchor, proof…
        })
        await assert.rejects(
            () => loadSessionState("failclosed-malformed", noopLogger),
            (error: any) => error instanceof PersistedStateError,
        )
    })

    it("POSITIVE CONTROL: a well-formed inherited-reading cutoff round-trips", async () => {
        // Without this, the rejections below could pass because the key is never read at all.
        await writeSidecar("cutoff-ok", {
            persistedVersion: 4,
            contextAwareness: { usableCapacity: null, activated: false, criticalActive: false, managementPhaseActive: false, inheritedReadingCutoff: 200 },
        })
        const loaded = await loadSessionState("cutoff-ok", noopLogger)
        assert.equal(loaded?.contextAwareness?.inheritedReadingCutoff, 200)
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
     * vacuously if the fixture were skipped wholesale (`isMessageCompacted` is true for any
     * message in the omit floor), so the positive rows in the same message are the control
     * that calibrates them.
     */
    function migrateRows(parts: any[], opts: { marked?: string[]; replaced?: [string, string][] }) {
        const state = createSessionState()
        state.lastCompaction = 0
        for (const callID of opts.marked ?? []) state.manage.toolIds.add(callID)
        for (const [callID, text] of opts.replaced ?? [])
            state.extractDistillReplacements.set(callID, text)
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
        const state = createSessionState()
        state.manage.toolIds.add("c1")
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
