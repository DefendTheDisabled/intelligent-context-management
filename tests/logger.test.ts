import { describe, it, mock, after } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Logger, flushLogs } from "../lib/logger.js"
import { insertPruneToolContext } from "../lib/messages/inject.js"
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

// Point the Logger at a fresh temp config home (read in the constructor).
function freshHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "icm-logtest-"))
    createdHomes.push(dir)
    process.env.XDG_CONFIG_HOME = dir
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

after(() => {
    if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG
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

    it("start-date bucketing: a midnight-crossing session stays in its START-date file", async () => {
        const home = freshHome()
        const startDay = "2026-03-14"
        const nextDay = "2026-03-15"

        mock.timers.enable({
            apis: ["Date"],
            now: new Date(`${startDay}T23:59:30Z`).getTime(),
        })
        try {
            // forSession captures startDate=2026-03-14 (mocked clock)
            const slog = new Logger(true).forSession("ses_mid")
            // Cross midnight, THEN log. write() resolves the path from the
            // captured startDate, not "now" — so the line lands in the 14th's file.
            mock.timers.setTime(new Date(`${nextDay}T00:00:30Z`).getTime())
            slog.info("after midnight line")
        } finally {
            // Restore real Date BEFORE flushing (path/line already captured synchronously).
            mock.timers.reset()
        }
        await flushLogs()

        const startFile = sessionLogPath(home, startDay, "ses_mid")
        assert.ok(existsSync(startFile), "log lands in the START-date file")
        assert.match(readFileSync(startFile, "utf8"), /after midnight line/)
        assert.ok(
            !existsSync(join(dailyDir(home), nextDay)),
            "no next-day folder created for a midnight-crossing session",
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
})

// ================================================================
// C3 — authoritative "Manageable map built | count=N" + refs snapshot
//
// Drives buildManageableIdMap through the exported insertPruneToolContext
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
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            supersedeWrites: { enabled: false },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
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

        const callIds = ["toolu_aaaaaa", "toolu_bbbbbb", "toolu_cccccc"]
        const state = createSessionState()
        state.sessionId = "ses_c3"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "capacity-threshold"
        state.resolvedMode = "optimize"
        state.manageableIdMapFrozen = false
        state.managementListInjected = false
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
        insertPruneToolContext(state, makeC3Config(), slog, messages)
        await flushLogs()

        const content = readFileSync(sessionLogPath(home, date, "ses_c3"), "utf8")
        const lines = content.split("\n")
        const mapped = lines.filter((l) => l.includes("Manageable item mapped"))
        const built = lines.filter((l) => l.includes("Manageable map built"))
        const refs = lines.filter((l) => l.includes("Manageable map refs"))

        assert.equal(state.manageableIdMap.size, 3, "all three items mapped")
        assert.equal(mapped.length, 3, "one per-item line per mapped item")
        assert.equal(built.length, 1, "exactly one summary line per build")
        assert.match(built[0], /count=3/, "count equals map size and per-item line count")

        // R3: refs snapshot is a full message-string list (untruncated), one line.
        assert.equal(refs.length, 1, "exactly one refs snapshot line")
        for (const id of callIds) {
            const frag = id.slice("toolu_".length, "toolu_".length + 6)
            assert.match(refs[0], new RegExp(`msg0001-${frag}`), `refs snapshot lists ${frag}`)
        }
    })
})
