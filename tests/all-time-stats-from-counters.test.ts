import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createSessionState } from "../lib/state/state.js"
import {
    loadAllSessionStats,
    loadAllSessionStatsFromCounters,
} from "../lib/state/persistence.js"
import { handleStatsCommand } from "../lib/commands/stats.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { SELECTED_CTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/selected-ctok-v5-opus.js"
import { saveSessionState } from "./v1-sidecar-save.js"

/**
 * Direct coverage for `loadAllSessionStatsFromCounters` — the durable-counter all-time aggregate.
 *
 * The counter path deliberately trades certification for cost: it never calls `readRaw` and never
 * re-certifies a graph, so it must earn its inclusion claims some other way. These cases pin the
 * two properties that makes defensible — that a readable session contributes EXACTLY what the
 * certified path would credit it, and that an unreadable counter is reported as excluded rather
 * than silently counted as zero.
 *
 * Isolation: every case except parity passes `dirsToScan` explicitly, so it reads a private temp
 * corpus and never consults the process's XDG storage. Parity deliberately uses the DEFAULT dirs,
 * because its whole point is that both readers see the same files.
 */

const logger: any = { debug() {}, info() {}, warn() {}, error() {} }

async function corpus(): Promise<{ icm: string; dcp: string; dirs: string[] }> {
    const root = await fs.mkdtemp(join(tmpdir(), "icm-counter-stats-"))
    const icm = join(root, "icm")
    const dcp = join(root, "dcp")
    await fs.mkdir(icm)
    await fs.mkdir(dcp)
    return { icm, dcp, dirs: [icm, dcp] }
}

/** A flat (pre-v7) sidecar carrying whatever `stats` shape the case is discriminating. */
async function writeFlat(dir: string, name: string, stats: unknown): Promise<void> {
    await fs.writeFile(join(dir, name), JSON.stringify({ persistedVersion: 6, stats }), "utf-8")
}

describe("all-time stats from durable counters", () => {
    it("(a) PARITY — a readable session contributes exactly the certified token sum", async () => {
        const saved = createSessionState()
        saved.sessionId = "counter-parity"
        saved.stats.totalManageTokens = 4242
        const raw: any[] = []
        assert.equal(await saveSessionState(saved, logger, raw), true)

        // Both readers over the SAME default storage dirs. `readRaw` succeeds here, so the
        // certified path includes the session and credits its counter.
        const certified = await loadAllSessionStats(logger, async () => raw)
        const counters = await loadAllSessionStatsFromCounters(logger)

        assert.equal(certified.sessionCount, counters.sessionCount, "same population")
        assert.equal(
            counters.totalTokens,
            certified.totalTokens,
            "the counter sum equals the certified token sum exactly — this is the claim that lets " +
                "the aggregate skip replay",
        )
        assert.equal(counters.totalTokens, 4242)
    })

    it("(b) a session whose raw is unavailable is INCLUDED and contributes its counter", async () => {
        const { icm, dirs } = await corpus()
        await writeFlat(icm, "no-raw.json", { totalManageTokens: 9999, manageTokenCounter: 0 })

        const counters = await loadAllSessionStatsFromCounters(logger, undefined, dirs)
        assert.equal(counters.sessionCount, 1, "no transcript is consulted, so none can be missing")
        assert.equal(counters.unavailableSessionCount, 0)
        assert.equal(counters.totalTokens, 9999, "tokens it really managed still count")
    })

    it("(c) an invalid or missing flat counter is UNAVAILABLE, never zero-counted", async () => {
        const { icm, dirs } = await corpus()
        // Each of these passed `Number(x) || 0` in some direction: strings coerced, negatives
        // survived, absent/NaN became a silent 0, Infinity was admitted outright.
        await writeFlat(icm, "string.json", { totalManageTokens: "123", manageTokenCounter: 0 })
        await writeFlat(icm, "negative.json", { totalManageTokens: -5, manageTokenCounter: 0 })
        await writeFlat(icm, "nan.json", { totalManageTokens: null, manageTokenCounter: 0 })
        await writeFlat(icm, "infinite.json", { totalManageTokens: 1e999, manageTokenCounter: 0 })
        await writeFlat(icm, "absent.json", { manageTokenCounter: 0 })
        await writeFlat(icm, "fraction.json", { totalManageTokens: 1.5, manageTokenCounter: 0 })
        await writeFlat(icm, "pending-bad.json", { totalManageTokens: 10, manageTokenCounter: "7" })
        // One good sidecar proves the run still aggregates rather than failing whole.
        await writeFlat(icm, "good.json", { totalManageTokens: 10, manageTokenCounter: 0 })

        const counters = await loadAllSessionStatsFromCounters(logger, undefined, dirs)
        assert.equal(counters.unavailableSessionCount, 7, "every malformed counter is excluded")
        assert.equal(counters.sessionCount, 1, "and none of them inflates the included population")
        assert.equal(
            counters.totalTokens,
            10,
            "an unreadable counter contributes NOTHING — not a silent zero that also claims coverage",
        )
    })

    it("(d) a v2/v3 sidecar's prune-era aliases are normalized and counted", async () => {
        const { icm, dirs } = await corpus()
        // Pre-rename grammar: `normalizeLegacyPersisted` is what makes these readable, and the
        // strict parser then applies the identical rule to the renamed fields.
        await fs.writeFile(
            join(icm, "legacy.json"),
            JSON.stringify({ stats: { totalPruneTokens: 777, pruneTokenCounter: 3 } }),
            "utf-8",
        )

        const counters = await loadAllSessionStatsFromCounters(logger, undefined, dirs)
        assert.equal(counters.unavailableSessionCount, 0, "the alias is valid input, not corruption")
        assert.equal(counters.sessionCount, 1)
        assert.equal(counters.totalTokens, 777)
    })

    it("(e) EPOCH ADDITIVITY — a tagged total overrides the flat total, with no double count", async () => {
        const { icm, dirs } = await corpus()
        // A MODERN epoch is required: `assertValidOrdinaryEpochTotals` rejects any key whose
        // arithmetic is the legacy profile, so the epoch must be built with a real selected
        // counter rather than from an identity alone.
        const selected = createOrdinaryBodyCounter(
            SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
            (t) => LEGACY_BODY_COUNTER.count(t) + 1,
        )
        const epoch = buildOrdinaryCounterEpoch(
            { providerId: "anthropic", modelId: "opus-alias", apiModelId: "claude-opus-5" },
            selected,
        )!
        assert.ok(epoch, "fixture: a canonical modern epoch was built")
        await writeFlat(icm, "tagged.json", {
            totalManageTokens: 100,
            manageTokenCounter: 0,
            counterEpoch: epoch,
            epochTotals: { [epoch]: { totalManageTokens: 40, manageTokenCounter: 0 } },
        })

        const counters = await loadAllSessionStatsFromCounters(logger, epoch, dirs)
        assert.equal(
            counters.totalTokens,
            40,
            "the tagged total for the selected epoch wins; the flat 100 is not added on top",
        )
        assert.equal(counters.sessionCount, 1)
        assert.equal(counters.omittedEpochSidecars, 0, "no other-epoch activity to report")
    })

    it("(f) sibling .bak/.tmp files are ignored and a dcp/ root is scanned", async () => {
        const { icm, dcp, dirs } = await corpus()
        await writeFlat(icm, "live.json", { totalManageTokens: 5, manageTokenCounter: 0 })
        await writeFlat(dcp, "legacy-root.json", { totalManageTokens: 50, manageTokenCounter: 0 })
        // Real sibling shapes from the writer: `.json.<uuid>.bak` and `.json.<pid>.<uuid>.tmp`.
        // Neither ends in `.json`, so neither may be read, counted, or excluded.
        await fs.writeFile(join(icm, "live.json.3f2a.bak"), "{ not json", "utf-8")
        await fs.writeFile(join(icm, "live.json.914.7c1d.tmp"), "{ not json", "utf-8")

        const counters = await loadAllSessionStatsFromCounters(logger, undefined, dirs)
        assert.equal(counters.sessionCount, 2, "both roots contribute; siblings are not sessions")
        assert.equal(counters.unavailableSessionCount, 0, "an ignored sibling is not a failure")
        assert.equal(counters.totalTokens, 55)
    })

    it("(g) the CURRENT session's own figures still come from exact in-memory state", async () => {
        const { icm, dirs } = await corpus()
        await writeFlat(icm, "other.json", { totalManageTokens: 9999, manageTokenCounter: 0 })

        const state = createSessionState()
        state.stats.totalManageTokens = 31
        let report = ""
        await handleStatsCommand({
            state,
            logger,
            sessionId: "current",
            messages: [],
            client: {
                session: {
                    messages: async () => {
                        throw new Error("the stats command must not read raw messages")
                    },
                    prompt: async ({ body }: any) => {
                        report = body.parts[0].text
                        return {}
                    },
                },
            },
        })

        const session = report.split("Saved sessions")[0]
        assert.match(session, /Cumulative tokens managed: ~31 tokens/, "in-memory, not a sidecar sum")
        assert.doesNotMatch(session, /9999|9\.9K/, "the corpus total never leaks into the session block")
        void dirs
    })
})
