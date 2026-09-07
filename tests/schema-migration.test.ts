import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { historicalV6Snapshot } from "./output-authority-fixtures.js"
import { computeHistoricalV6RecordIntegrity, type V6ExactCompressCommitRecord } from "../lib/state/output-authority-historical-v6.js"
import * as fs from "fs/promises"
import { join } from "path"
import { tmpdir } from "os"
import { makePreCutoverOutputSidecar } from "./output-authority-fixtures.js"

// ================================================================
// CP-ICM-schema-coherence — prune→manage back-compat shims (BEHAVIORAL proof).
//
// The rename changed string-keyed surfaces the compiler cannot see:
//   DD-4 — the serialized session container key `prune`→`manage`, plus stats keys
//          pruneTokenCounter/totalPruneTokens → manageTokenCounter/totalManageTokens.
//   DD-2 — the config keys pruneNotification/pruneNotificationType → manageNotification*.
// Both carry a back-compat shim so a pre-rename session file / icm.jsonc still loads.
// These tests are the proof of those shims. By design, the existing source-coupled
// fixtures were migrated to the CURRENT `manage` schema during the test-layer update;
// the LEGACY `prune`-keyed coverage lives HERE.
//
// Harness note: persistence.ts computes STORAGE_BASE at module-eval from
// process.env.XDG_DATA_HOME. ES imports hoist before code, so EVERY ICM module is
// dynamic-imported in before() AFTER the env is set (config too, in case it transitively
// loads persistence).
// ================================================================

const TEST_XDG = join(tmpdir(), `icm-schema-migration-${process.pid}-${Date.now()}`)
const ICM_DIR = join(TEST_XDG, "opencode", "storage", "plugin", "icm")

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

let normalizeLegacyPersisted: any
let loadAllSessionStats: any
let countDistinctManagedMessages: any
let createSessionState: any
let restoreFromPersistence: any
let migratePersistedStateToV4: any
let migrateConfigData: any
let getInvalidConfigKeys: any
let validateConfigTypes: any
let defaultConfig: any
let deepCloneConfig: any
let REMOVED_TOOL_OUTPUT_REPLACEMENT: any
let REMOVED_TOOL_ERROR_INPUT_REPLACEMENT: any
let REMOVED_QUESTION_INPUT_REPLACEMENT: any

before(async () => {
    process.env.XDG_DATA_HOME = TEST_XDG
    ;({ migrateConfigData, getInvalidConfigKeys, validateConfigTypes, defaultConfig, deepCloneConfig } =
        await import("../lib/config.js"))
    ;({ normalizeLegacyPersisted, loadAllSessionStats, countDistinctManagedMessages } = await import(
        "../lib/state/persistence.js"
    ))
    ;({ createSessionState, restoreFromPersistence } = await import("../lib/state/state.js"))
    ;({ migratePersistedStateToV4 } = await import("../lib/state/migration.js"))
    ;({
        REMOVED_TOOL_OUTPUT_REPLACEMENT,
        REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
        REMOVED_QUESTION_INPUT_REPLACEMENT,
    } = await import("../lib/messages/apply-management.js"))
})

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

async function writeRawSessionFile(sessionId: string, obj: any): Promise<void> {
    await fs.mkdir(ICM_DIR, { recursive: true })
    await fs.writeFile(join(ICM_DIR, `${sessionId}.json`), JSON.stringify(obj), "utf-8")
}

function legacyPruneSidecar(fixture: Parameters<typeof makePreCutoverOutputSidecar>[0]): any {
    return makePreCutoverOutputSidecar({ ...fixture, containerKey: "prune" })
}

// ----------------------------------------------------------------
// DD-4 — normalizeLegacyPersisted (the on-load shim, unit-level)
// ----------------------------------------------------------------
describe("DD-4 normalizeLegacyPersisted: legacy `prune` snapshot → `manage`", () => {
    it("maps the legacy container key prune→manage and removes the old key", () => {
        const out = normalizeLegacyPersisted({
            ...makePreCutoverOutputSidecar({ containerKey: "prune", toolIds: ["t1", "t2"], messageIds: ["m1"] }),
            stats: {},
        })
        assert.deepEqual(out.manage.toolIds, ["t1", "t2"], "manage receives the legacy prune container")
        assert.deepEqual(out.manage.messageIds, ["m1"])
        assert.equal(out.prune, undefined, "legacy prune key deleted")
    })

    it("maps legacy stats keys pruneTokenCounter/totalPruneTokens → manage*", () => {
        const out = normalizeLegacyPersisted({
            prune: { toolIds: [], messageIds: [] },
            stats: { pruneTokenCounter: 7, totalPruneTokens: 70 },
        })
        assert.equal(out.stats.manageTokenCounter, 7)
        assert.equal(out.stats.totalManageTokens, 70)
        assert.equal(out.stats.pruneTokenCounter, undefined)
        assert.equal(out.stats.totalPruneTokens, undefined)
    })

    it("is presence-guarded: a current `manage`-schema object is untouched", () => {
        const out = normalizeLegacyPersisted({
            ...makePreCutoverOutputSidecar({ toolIds: ["y"], messageIds: [] }),
            stats: { manageTokenCounter: 1, totalManageTokens: 9 },
        })
        assert.equal(out.manage.toolIds[0], "y")
        assert.equal(out.stats.manageTokenCounter, 1, "existing manage stats not overwritten")
        assert.equal(out.stats.totalManageTokens, 9)
    })

    it("does not overwrite an existing `manage` when both keys are present (manage wins)", () => {
        const out = normalizeLegacyPersisted({
            ...makePreCutoverOutputSidecar({ containerKey: "prune", toolIds: ["p"], messageIds: [] }),
            ...makePreCutoverOutputSidecar({ toolIds: ["m"], messageIds: [] }),
        })
        assert.equal(out.manage.toolIds[0], "m", "existing manage retained, not clobbered by legacy prune")
    })

    it("tolerates a null / non-object input", () => {
        assert.equal(normalizeLegacyPersisted(null), null)
        assert.equal(normalizeLegacyPersisted(undefined), undefined)
    })
})

// ----------------------------------------------------------------
// DD-4 — full load paths (validation site + aggregation site)
// ----------------------------------------------------------------
describe("DD-4 load paths: a legacy `prune`-keyed file loads and content stays suppressed", () => {
    const textRaw = (id: string) => ({ info: { id, role: "assistant", time: { created: 1 } }, parts: [{ id: `p-${id}`, type: "text", text: "original text" }] })
    const toolRaw = (id: string) => ({ info: { id: `parent-${id}`, role: "assistant", time: { created: 2 } }, parts: [{
        id: `p-${id}`, type: "tool", tool: "read", callID: id,
        state: { status: "completed", input: {}, output: "original body", title: "read",
            metadata: {}, time: { start: 1, end: 2 } },
    }] })
    const rawFor = async (id: string) => {
        if (id === "legacy-prune-container") return [textRaw("m1"), toolRaw("t1"), toolRaw("t2")]
        if (id === "legacy-origins") return [textRaw("msg0001"), textRaw("msg0002"), textRaw("msg0003")]
        if (id === "legacy-stats-agg") return [textRaw("m1"), textRaw("m2"), toolRaw("x")]
        if (id === "cp051-unmarked-history") return [...["floor", "overlap", "flat", "exact"].map(textRaw), toolRaw("commit")]
        if (id === "cp051-marked-history") return [...["marked-floor", "marked-exact"].map(textRaw), toolRaw("commit")]
        throw new Error(`No raw fixture registered for ${id}`)
    }
    it("restoreFromPersistence loads a legacy prune-keyed file (passes validation) and keeps removed ids suppressed", async () => {
        await writeRawSessionFile("legacy-prune-container", {
            ...legacyPruneSidecar({ toolIds: ["t1", "t2"], messageIds: ["m1"] }),
            compressSummaries: [],
            stats: { pruneTokenCounter: 0, totalPruneTokens: 12 },
            contextAwareness: { activated: true, managementCycleCount: 1 },
            lastUpdated: new Date().toISOString(),
        })
        const r = createSessionState()
        const errors: any[] = []
        const logger = { ...noopLogger, error: (_message: string, details: any) => errors.push(details) }
        const persisted = await restoreFromPersistence(r, "legacy-prune-container", logger, await rawFor("legacy-prune-container"))
        assert.notEqual(
            persisted,
            null,
            errors.at(-1)?.detail ?? r.persistedStateUnreadable ??
                "legacy prune-keyed file loads (shim maps prune→manage before the manage.toolIds validation)",
        )
        assert.equal(r.outputAuthority.outputs.revisions.t1.revisions[0].representation.kind, "prune", "previously-removed t1 still suppressed across the rename")
        assert.equal(r.outputAuthority.outputs.revisions.t2.revisions[0].representation.kind, "prune", "previously-removed t2 still suppressed")
        assert.deepEqual(
            Object.hasOwn(r, "pendingLegacyManageMessageIds"),
            false,
            "atomic migration retires the temporary carrier before installation",
        )
        assert.equal(Object.hasOwn(r.manage, "messageIds"), false, "conversion input is not live authority")
        assert.equal(Object.hasOwn(r, "legacyPersistedMigrationPending"), false)
        assert.deepEqual(
            r.outputAuthority.legacyCompressedMessageIds,
            ["m1"],
            "the raw-dependent conversion keeps the removed message suppressed in the durable floor",
        )
    })

    it("preserves origin source VALUES prune/extract-distill/sweep through the rename (value KEEP, type renamed)", async () => {
        await writeRawSessionFile("legacy-origins", {
            ...legacyPruneSidecar({
                toolIds: ["a", "b", "c"],
                messageIds: [],
                origins: {
                    a: { source: "prune", originMessageId: "msg0001" },
                    b: { source: "extract-distill", originMessageId: "msg0002" },
                    c: { source: "sweep", originMessageId: "msg0003" },
                },
            }),
            compressSummaries: [],
            stats: { pruneTokenCounter: 0, totalPruneTokens: 0 },
            contextAwareness: { activated: true, managementCycleCount: 0 },
            lastUpdated: new Date().toISOString(),
        })
        const r = createSessionState()
        const errors: any[] = []
        const logger = { ...noopLogger, error: (_message: string, details: any) => errors.push(details) }
        assert.ok(
            await restoreFromPersistence(r, "legacy-origins", logger, await rawFor("legacy-origins")),
            errors.at(-1)?.detail ?? r.persistedStateUnreadable ?? "legacy origin sidecar loads",
        )
        const origins = new Map(r.outputAuthority.outputs.unresolvedLegacyOutputBaselines.map((entry: { callId: string; origin?: { source: string } }) => [entry.callId, entry.origin?.source]))
        assert.equal(origins.get("a"), "prune", "the prune-tool source value is KEPT in unresolved historical evidence")
        assert.equal(origins.get("b"), "extract-distill")
        assert.equal(origins.get("c"), "sweep")
        for (const entry of r.outputAuthority.outputs.unresolvedLegacyOutputBaselines) {
            assert.equal(Object.hasOwn(entry, "replacement"), false, "absence stays absent, not an own undefined JSON field")
        }
        assert.deepEqual(r.outputAuthority.outputs.revisions, {}, "quarantined origin history has no active stream or body address")
    })

    it("loadAllSessionStats counts a legacy prune-keyed file (delta-isolated; would be 0 without the shim)", async () => {
        const before = await loadAllSessionStats(noopLogger, rawFor)
        await writeRawSessionFile("legacy-stats-agg", {
            ...legacyPruneSidecar({ toolIds: ["x"], messageIds: ["m1", "m2"] }),
            compressSummaries: [],
            stats: { pruneTokenCounter: 0, totalPruneTokens: 100 },
            contextAwareness: { activated: true, managementCycleCount: 0 },
            lastUpdated: new Date().toISOString(),
        })
        const after = await loadAllSessionStats(noopLogger, rawFor)
        assert.equal(
            after.totalTokens - before.totalTokens,
            100,
            "legacy totalPruneTokens counted as totalManageTokens via the shim",
        )
        assert.equal(after.totalTools - before.totalTools, 1, "legacy manage.toolIds length counted")
        assert.equal(after.sessionCount - before.sessionCount, 1, "legacy session counted")
    })

    it("derives the all-time distinct-message population from era-appropriate retained history", async () => {
        const exact = (ids: string[]): V6ExactCompressCommitRecord => {
            const record: V6ExactCompressCommitRecord = {
                kind: "exact-compress", createdBlockId: 1,
                authoredKey: { messageOrdinal: 0, messageCreatedAt: 2, messageId: "parent-commit", partIndex: 0, partId: "p-commit", callId: "commit" },
                selectedSourceMessageIds: ids, removableMessageIds: ids, omittedMessageIds: ids,
                marginallyNewlyOmittedMessageIds: ids, retainedMessageIds: [], inducedOutputIds: [],
                anchorMessageId: ids[0], storedSummary: "historic summary", consumedBlocks: [], preserveEvidence: [],
                commit: { kind: "tool-call", messageId: "parent-commit", partId: "p-commit", callId: "commit" },
                originProof: { kind: "bound-candidate", originBoundFingerprint: "synthetic-history-stats-fixture" },
                forkLineage: [], recordIntegrityFingerprint: "",
            }
            record.recordIntegrityFingerprint = computeHistoricalV6RecordIntegrity(record)
            return record
        }
        const before = await loadAllSessionStats(noopLogger, rawFor)
        await writeRawSessionFile("cp051-unmarked-history", {
            ...historicalV6Snapshot(), compressionOmissionAuthority: undefined,
            manage: { toolIds: [], messageIds: ["flat", "overlap"], revisions: {}, regionRevisions: {}, regionEvidence: {} },
            legacyCompressedMessageIds: ["floor", "overlap"],
            compressJournal: [
                exact(["exact", "overlap"]),
            ],
            nextCompressBlockId: 2,
            stats: { manageTokenCounter: 0, totalManageTokens: 1 },
        })
        await writeRawSessionFile("cp051-marked-history", {
            ...historicalV6Snapshot(),
            compressionOmissionAuthority: "journal",
            manage: { toolIds: [], messageIds: [], revisions: {}, regionRevisions: {}, regionEvidence: {} },
            legacyCompressedMessageIds: ["marked-floor"],
            compressJournal: [
                exact(["marked-exact", "marked-floor"]),
            ],
            nextCompressBlockId: 2,
            stats: { manageTokenCounter: 0, totalManageTokens: 1 },
        })

        const after = await loadAllSessionStats(noopLogger, rawFor)
        assert.equal(
            after.totalMessages - before.totalMessages,
            6,
            "unmarked |L ∪ flat ∪ exact| = 4 and marked |L ∪ exact| = 2",
        )
        assert.equal(
            countDistinctManagedMessages({
                compressionOmissionAuthority: "journal",
                manage: { messageIds: ["inert-marked-flat"] },
                legacyCompressedMessageIds: ["floor"],
                compressJournal: [],
            }),
            1,
            "the flat compatibility member is excluded whenever the marker is present",
        )
    })
})

// ----------------------------------------------------------------
// DD-2 — config key shim (pruneNotification* → manageNotification*)
// ----------------------------------------------------------------
describe("DD-2 config shim: legacy pruneNotification* keys accepted + migrated", () => {
    it("migrateConfigData rewrites the legacy keys forward and drops them", () => {
        const data: any = { pruneNotification: "off", pruneNotificationType: "toast" }
        migrateConfigData(data)
        assert.equal(data.manageNotification, "off")
        assert.equal(data.manageNotificationType, "toast")
        assert.equal(data.pruneNotification, undefined, "legacy key removed after migration")
        assert.equal(data.pruneNotificationType, undefined)
    })

    it("migrateConfigData is presence-guarded: a set manageNotification wins over the legacy alias", () => {
        const data: any = { pruneNotification: "off", manageNotification: "detailed" }
        migrateConfigData(data)
        assert.equal(data.manageNotification, "detailed", "new key not overwritten by the legacy alias")
    })

    it("getInvalidConfigKeys does NOT flag the deprecated pruneNotification* aliases", () => {
        const invalid = getInvalidConfigKeys({ pruneNotification: "off", pruneNotificationType: "toast" })
        assert.equal(invalid.includes("pruneNotification"), false, "deprecated alias accepted, not flagged unknown")
        assert.equal(invalid.includes("pruneNotificationType"), false)
    })

    it("getInvalidConfigKeys remains selective (a genuinely unknown key is still flagged)", () => {
        const invalid = getInvalidConfigKeys({ pruneNotification: "off", bogusKey: 1 })
        assert.equal(invalid.includes("bogusKey"), true, "unknown key still flagged")
        assert.equal(invalid.includes("pruneNotification"), false, "alias still accepted alongside")
    })

    it("validateConfigTypes accepts a valid legacy pruneNotification* value (dual-read)", () => {
        const errs = validateConfigTypes({ pruneNotification: "off", pruneNotificationType: "toast" })
        assert.equal(
            errs.filter((e: any) => e.key.startsWith("manageNotification")).length,
            0,
            "legacy values validate clean under the new key",
        )
    })

    it("validateConfigTypes reports a bad legacy value under the new manageNotification key", () => {
        const errs = validateConfigTypes({ pruneNotification: "bogus" })
        assert.equal(
            errs.some((e: any) => e.key === "manageNotification"),
            true,
            "invalid legacy value surfaced under the new key name",
        )
    })

    it("validateConfigTypes honors the new manageNotification* keys", () => {
        const errs = validateConfigTypes({ manageNotification: "detailed", manageNotificationType: "chat" })
        assert.equal(errs.filter((e: any) => e.key.startsWith("manageNotification")).length, 0)
    })

    it("the default config uses the new manage* schema", () => {
        const cfg: any = deepCloneConfig(defaultConfig)
        assert.equal(cfg.manageNotification, "detailed")
        assert.equal(cfg.manageNotificationType, "chat")
        assert.equal(cfg.pruneNotification, undefined, "no legacy key in defaults")
    })
})

describe("CP-044 snapshot config schema compatibility", () => {
    it("recognizes both new keys without Unknown keys warnings", () => {
        const invalid = getInvalidConfigKeys({
            snapshots: "all",
            snapshotRetention: {
                plainDays: 14,
                retainDays: 45,
                sweepIntervalHours: 24,
                sessionCapGiB: 4,
            },
        })
        assert.deepEqual(invalid, [])
    })
})

// ----------------------------------------------------------------
// Value-preservation guard — REMOVED_* stub strings are byte-identical
// ----------------------------------------------------------------
describe("REMOVED_* stub VALUES are unchanged (calculateTokensSaved depends on byte-identity)", () => {
    it("the three removal-stub strings match the DCP baseline values exactly", () => {
        // The prune→manage rename renamed the IDENTIFIERS (PRUNED_*→REMOVED_*) ONLY.
        // calculateTokensSaved tokenizes these strings as the surviving-stub size, so a VALUE
        // edit would silently shift prune/sweep/compress token accounting (tsc cannot catch it).
        assert.equal(
            REMOVED_TOOL_OUTPUT_REPLACEMENT,
            "[Output removed — information served its purpose]",
        )
        assert.equal(REMOVED_TOOL_ERROR_INPUT_REPLACEMENT, "[input removed due to failed tool call]")
        assert.equal(
            REMOVED_QUESTION_INPUT_REPLACEMENT,
            "[questions removed - see output for user's answers]",
        )
    })
})
