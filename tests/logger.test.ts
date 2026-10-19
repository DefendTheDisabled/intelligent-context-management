import { describe, it, mock, after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Logger, flushLogs, __resetSessionLogState } from "../lib/logger.js"
import { resetLogRootForTests } from "../lib/log-root.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { createSessionState } from "../lib/state/state.js"

// ================================================================
// CP-ICM-logging — per-session files (C1), serialized non-lossy
// writes (C2), authoritative summary line (C3).
//
// These tests exercise the REAL Logger writing to a temp XDG home, so
// they validate the file path, serialization, and drain end-to-end.
// ================================================================

const createdHomes: string[] = []
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME

// Point the Logger at a fresh temp config home. The process resolves its log root
// once (CP-ctx-072 D2), so the test-only reset makes the next Logger resolve here.
function freshHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "icm-logtest-"))
    createdHomes.push(dir)
    process.env.XDG_CONFIG_HOME = dir
    resetLogRootForTests()
    return dir
}

function dailyDir(home: string): string {
    return join(home, "opencode", "logs", "icm", "daily")
}

function sessionLogPath(home: string, date: string, sess: string): string {
    return join(dailyDir(home), date, `${date}_${sess}.log`)
}

function today(): string {
    return new Date().toISOString().split("T")[0]
}

// Reset module-scope logging state before each test so the per-session
// start-date cache (and the chain/dir maps + failure flag) never leak across
// tests. Without this, a cached start-date or stale chain would make the suite
// order-dependent.
beforeEach(() => {
    __resetSessionLogState()
})

after(() => {
    if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG
    resetLogRootForTests()
    for (const dir of createdHomes) {
        try {
            rmSync(dir, { recursive: true, force: true })
        } catch {
            /* best-effort cleanup */
        }
    }
})

// ================================================================
// C1 — per-session path + start-date bucketing + isolation
// ================================================================
describe("C1 — per-session daily files", () => {
    it("scoped logger writes to daily/<date>/<date>_<sessID>.log (folder auto-created)", async () => {
        const home = freshHome()
        const date = today()
        const slog = new Logger(true).forSession("ses_path")
        slog.info("hello world")
        await flushLogs()

        const p = sessionLogPath(home, date, "ses_path")
        assert.ok(existsSync(p), `expected per-session file at ${p}`)
        assert.match(readFileSync(p, "utf8"), /hello world/)
    })

    it("start-date stability: REPEATED forSession() across UTC midnight stays in the START-date file", async () => {
        const home = freshHome()
        const startDay = "2026-03-14"
        const nextDay = "2026-03-15"

        mock.timers.enable({
            apis: ["Date"],
            now: new Date(`${startDay}T23:59:30Z`).getTime(),
        })
        try {
            const base = new Logger(true)
            // First forSession (before midnight) caches startDate = 2026-03-14.
            base.forSession("ses_mid").info("before midnight")
            // Cross midnight, then RE-CREATE the wrapper — the real runtime pattern
            // (a fresh forSession every step). Pre-fix, these calls re-captured
            // 2026-03-15 and split the session across two date folders; post-fix the
            // module-scope cache reuses 2026-03-14.
            mock.timers.setTime(new Date(`${nextDay}T00:00:30Z`).getTime())
            base.forSession("ses_mid").info("after midnight 1")
            base.forSession("ses_mid").info("after midnight 2")
        } finally {
            // Restore real Date BEFORE flushing (paths/lines captured synchronously).
            mock.timers.reset()
        }
        await flushLogs()

        const startFile = sessionLogPath(home, startDay, "ses_mid")
        assert.ok(existsSync(startFile), "all lines land in the START-date file")
        const content = readFileSync(startFile, "utf8")
        assert.match(content, /before midnight/)
        assert.match(content, /after midnight 1/)
        assert.match(content, /after midnight 2/)
        assert.ok(
            !existsSync(join(dailyDir(home), nextDay)),
            "NO next-day folder — forSession() re-created after midnight reused the cached start-date",
        )
    })

    it("session isolation: primary + subagent write to two distinct files, no cross-writes", async () => {
        const home = freshHome()
        const date = today()
        const base = new Logger(true)
        const primary = base.forSession("ses_primary")
        const subagent = base.forSession("ses_subagent")

        // Interleave writes from both sessions.
        primary.info("P-1")
        subagent.info("S-1")
        primary.info("P-2")
        subagent.info("S-2")
        await flushLogs()

        const pc = readFileSync(sessionLogPath(home, date, "ses_primary"), "utf8")
        const sc = readFileSync(sessionLogPath(home, date, "ses_subagent"), "utf8")

        assert.ok(pc.includes("P-1") && pc.includes("P-2"), "primary file has its lines")
        assert.ok(!pc.includes("S-1") && !pc.includes("S-2"), "no subagent lines in primary file")
        assert.ok(sc.includes("S-1") && sc.includes("S-2"), "subagent file has its lines")
        assert.ok(!sc.includes("P-1") && !sc.includes("P-2"), "no primary lines in subagent file")
    })

    it("base (unscoped) logger keeps the legacy flat daily/<date>.log (forward-only, DD-4)", async () => {
        const home = freshHome()
        const date = today()
        const base = new Logger(true)
        base.info("base line")
        await flushLogs()

        const flat = join(dailyDir(home), `${date}.log`)
        assert.ok(existsSync(flat), "flat daily file exists for the base logger")
        assert.match(readFileSync(flat, "utf8"), /base line/)
    })
})

describe("CP-044 C-18 — independent daily and snapshot gates", () => {
    it("forSession propagates both gates; the one-argument disabled stub disables both", () => {
        const scoped = new Logger(true, "management").forSession("ses_propagation")
        assert.equal(scoped.enabled, true)
        assert.equal(scoped.snapshotMode, "management")

        const disabled = new Logger(false).forSession("ses_disabled")
        assert.equal(disabled.enabled, false)
        assert.equal(disabled.snapshotMode, "off")
    })

    it("a snapshot-enabled debug-disabled logger writes only the snapshot stream", async () => {
        const home = freshHome()
        const date = today()
        const logger = new Logger(false, "all").forSession("ses_snapshot_only")
        logger.info("daily line must remain absent")
        await logger.saveContext("ses_snapshot_only", [
            {
                info: { role: "user", id: "removed" },
                parts: [{ type: "text", text: "kept" }],
            },
        ])
        await flushLogs()

        assert.equal(existsSync(sessionLogPath(home, date, "ses_snapshot_only")), false)
        assert.equal(
            existsSync(join(home, "opencode", "logs", "icm", "context", "ses_snapshot_only")),
            true,
        )
    })
})

// ================================================================
// C2 — serialized, non-lossy writes + drain + error visibility
//
// NOTE: the concurrency test encodes the POST-C2 invariant. Against
// the pre-C2 fire-and-forget writeFile it would be expected-red
// (interleaved/dropped lines); C2 makes it green.
// ================================================================
describe("C2 — serialized non-lossy writes", () => {
    it("concurrent writes: all N lines present, none dropped or prefix-corrupted, in order", async () => {
        const home = freshHome()
        const date = today()
        const slog = new Logger(true).forSession("ses_conc")

        const N = 80
        // Rapid synchronous enqueue — the per-file chain must serialize these.
        for (let i = 0; i < N; i++) slog.info(`line-${i}`)
        await flushLogs()

        const lines = readFileSync(sessionLogPath(home, date, "ses_conc"), "utf8")
            .split("\n")
            .filter(Boolean)

        assert.equal(lines.length, N, "every line present (none dropped)")
        for (let i = 0; i < N; i++) {
            // Each line must retain its full prefix: ISO timestamp + level + component.
            assert.match(
                lines[i],
                /^\d{4}-\d{2}-\d{2}T[\d:.]+Z INFO\s+\S+: line-\d+$/,
                `line ${i} is intact (not prefix-corrupted): ${JSON.stringify(lines[i])}`,
            )
            // Order preserved by the chain.
            assert.equal(Number(lines[i].match(/line-(\d+)/)![1]), i, `line ${i} in order`)
        }
    })

    it("flushLogs drains all queued writes before resolving", async () => {
        const home = freshHome()
        const date = today()
        const slog = new Logger(true).forSession("ses_drain")
        for (let i = 0; i < 25; i++) slog.info(`d-${i}`)
        await flushLogs()
        const lines = readFileSync(sessionLogPath(home, date, "ses_drain"), "utf8")
            .split("\n")
            .filter(Boolean)
        assert.equal(lines.length, 25, "all queued writes landed after the drain")
    })

    it("write failure surfaces via console.error (not silently swallowed)", async () => {
        const home = freshHome()
        const date = today()
        // Pre-create a FILE where the per-session date FOLDER should be, so the
        // append to a child path fails (ENOTDIR) — a deterministic, cross-platform
        // failure that the chain's catch must surface.
        mkdirSync(dailyDir(home), { recursive: true })
        writeFileSync(join(dailyDir(home), date), "i am a file, not a directory")

        const captured: unknown[] = []
        const originalError = console.error
        console.error = (...args: unknown[]) => {
            captured.push(args)
        }
        try {
            const slog = new Logger(true).forSession("ses_err")
            slog.info("this write should fail")
            await flushLogs()
        } finally {
            console.error = originalError
        }

        assert.ok(captured.length >= 1, "a write failure surfaced via console.error")
        assert.match(String((captured[0] as unknown[])[0]), /ICM logger/)
    })

    it("a failed append keeps the per-file chain healthy (next write to same file succeeds)", async () => {
        const home = freshHome()
        const date = today()
        // Block the session's date FOLDER with a FILE so the first append fails (ENOTDIR).
        mkdirSync(dailyDir(home), { recursive: true })
        writeFileSync(join(dailyDir(home), date), "blocking file, not a directory")

        const originalError = console.error
        console.error = () => {} // silence the expected one-time failure warning
        try {
            const slog = new Logger(true).forSession("ses_chain")
            slog.info("A — should fail (folder is a file)")
            await flushLogs() // A's append fails, is caught, and the chain RESOLVES

            // Unblock: replace the blocking file with the real date directory.
            rmSync(join(dailyDir(home), date), { force: true })
            mkdirSync(join(dailyDir(home), date), { recursive: true })

            slog.info("B — must still be written after the prior failure")
            await flushLogs()
        } finally {
            console.error = originalError
        }

        // Without the `.catch(reportLogWriteFailure)`, A's rejection would poison
        // the file's chain and B's append would be skipped — B present proves the
        // chain survived the failure.
        const p = sessionLogPath(home, date, "ses_chain")
        assert.ok(existsSync(p), "session file exists after unblocking")
        assert.match(
            readFileSync(p, "utf8"),
            /B — must still be written/,
            "subsequent write succeeded (per-file chain survived the failure)",
        )
    })
})

// ================================================================
// C3 — authoritative "Manageable map built | count=N" + refs snapshot
//
// Drives buildManageableIdMap through the exported insertManagementContext
// with a REAL session-scoped logger, then reads the per-session file and
// asserts: count === manageableIdMap.size === number of per-item lines,
// and the refs snapshot lists every compound ref (R3: full list, untruncated).
// ================================================================
function makeC3Config(): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
        },
        tools: {
            settings: { protectedTools: ["task"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

describe("C3 — authoritative manageable-map summary line", () => {
    it("count === map size === number of 'Manageable item mapped' lines; refs snapshot lists all", async () => {
        const home = freshHome()
        const date = today()

        // FOUR refs: formatData only truncates ABOVE 3 elements, so 4 makes the R3
        // message-string guard real — a data-array regression would emit "...+1".
        const callIds = ["toolu_aaaaaa", "toolu_bbbbbb", "toolu_cccccc", "toolu_dddddd"]
        const state = createSessionState()
        state.sessionId = "ses_c3"
        state.agentName = "test-agent"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "capacity-threshold"
        state.resolvedMode = "optimize"
        // CP-ctx-047 step 6: `managementListInitialized` was seeded here beside the freeze flag
        // because the growth gate read BOTH. Item 10 replaced that list-owned readiness conjunct
        // with `manageableIdMapFrozen` (above), and step 6 deletes the field, so the seed is
        // dead. The gate's readiness contract is guarded where it lives, by the growth-gate
        // tests; this fixture only needs the surviving flag.
        state.manageableIdMapFrozen = false
        for (const id of callIds) {
            state.toolParameters.set(id, {
                tool: "bash",
                parameters: { command: `echo ${id}` },
                step: 0,
                tokenCount: 100,
            })
        }
        state.toolIdList = [...callIds]
        state.messageRefs.byRawId.set("rawAsst", "msg0001")

        const messages: any[] = [
            {
                info: { id: "rawUser", sessionID: "ses_c3", role: "user", time: { created: Date.now() } },
                parts: [
                    { type: "text", text: "go", id: "rawUser_p", messageID: "rawUser", sessionID: "ses_c3" },
                ],
            },
            {
                info: {
                    id: "rawAsst",
                    sessionID: "ses_c3",
                    role: "assistant",
                    time: { created: Date.now() },
                },
                parts: callIds.map((id) => ({
                    type: "tool",
                    callID: id,
                    tool: "bash",
                    state: { status: "completed", input: { command: `echo ${id}` }, output: "ok" },
                })),
            },
        ]

        const slog = new Logger(true).forSession("ses_c3")
        insertManagementContext(state, makeC3Config(), slog, messages)
        await flushLogs()

        const content = readFileSync(sessionLogPath(home, date, "ses_c3"), "utf8")
        const lines = content.split("\n")
        const mapped = lines.filter((l) => l.includes("Manageable item mapped"))
        const built = lines.filter((l) => l.includes("Manageable map built"))
        const refs = lines.filter((l) => l.includes("Manageable map refs"))

        assert.equal(state.manageableIdMap.size, 4, "all four items mapped")
        assert.equal(mapped.length, 4, "one per-item line per mapped item")
        assert.equal(built.length, 1, "exactly one summary line per build")
        assert.match(built[0], /count=4/, "count equals map size and per-item line count")

        // R3: refs snapshot is the FULL message-string list (untruncated), one line.
        assert.equal(refs.length, 1, "exactly one refs snapshot line")
        for (const id of callIds) {
            const frag = id.slice("toolu_".length, "toolu_".length + 6)
            assert.match(refs[0], new RegExp(`msg0001-${frag}`), `refs snapshot lists ${frag}`)
        }
        assert.ok(
            !refs[0].includes("...+"),
            "refs snapshot is NOT truncated (a data-array regression would emit '...+N')",
        )
    })
})
