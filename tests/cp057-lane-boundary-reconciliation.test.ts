import { describe, it, beforeEach, after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Logger, flushLogs, __resetSessionLogState } from "../lib/logger.js"
import { CompressionGraphError } from "../lib/state/compress-journal.js"
import { settleFailedManagementAttempt, stageOperation } from "../lib/state/staged-queue.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import type { StagedOperationDraft } from "../lib/state/types.js"

/**
 * CP-ctx-057 verification.
 *
 * C4 — the pre-commit exception message reaches the shared failure log.
 *
 * EVERY C4 CASE DRIVES A REAL `Logger` WRITING TO A REAL FILE, and that is the whole
 * design of this suite rather than a preference. The defect C4 repairs lives inside
 * `Logger.formatData`, so a fake logger that captures the payload object never reaches it:
 * `tests/journal-queue-support-exports.test.ts:227-247` asserts `payload.error === "boom"`
 * and passes identically before and after this fix. A test that cannot fail when the
 * mechanism is absent has discriminated nothing. The controls below therefore read the
 * SERIALIZED BYTES back off disk.
 */

// ---------------------------------------------------------------------------
// Real-Logger harness (same shape as tests/logger.test.ts — the Logger reads
// XDG_CONFIG_HOME in its constructor, so the env var must be set before `new`).
// ---------------------------------------------------------------------------

const createdHomes: string[] = []
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME

function freshHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "icm-cp057-"))
    createdHomes.push(dir)
    process.env.XDG_CONFIG_HOME = dir
    return dir
}

function today(): string {
    return new Date().toISOString().split("T")[0]
}

function sessionLogPath(home: string, date: string, sess: string): string {
    return join(home, "opencode", "logs", "icm", "daily", date, `${date}_${sess}.log`)
}

beforeEach(() => {
    __resetSessionLogState()
})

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

function stagedState() {
    const state = createTestSessionState()
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c0"],
        plannedDelta: 100,
        origins: new Map(),
    } as unknown as StagedOperationDraft)
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 100,
        origins: new Map(),
    } as unknown as StagedOperationDraft)
    return state
}

/**
 * Settle one failure through a real Logger and return the serialized event line.
 *
 * `logger.ts:206` composes `${timestamp} ${level} ${component}: ${message} | ${dataStr}`,
 * and `formatData` walks `Object.entries` in insertion order, so `errorMessage` — added
 * last in the payload — is the final field on the line. Everything after `errorMessage=`
 * up to the newline is therefore its value, which is what makes a message containing
 * spaces recoverable without ambiguity.
 */
async function settleAndReadLine(error: unknown, stage: "prepare" | "commit" | "persist" | "overflow-commit" = "commit") {
    const home = freshHome()
    const sess = `ses_cp057_${Math.random().toString(36).slice(2, 10)}`
    const logger = new Logger(true).forSession(sess)
    const state = stagedState()

    assert.equal(state.stagedOps.length, 2, "FIXTURE PRECONDITION: two operations are genuinely staged")

    settleFailedManagementAttempt(state, logger as any, { stage, error })
    await flushLogs()

    const contents = readFileSync(sessionLogPath(home, today(), sess), "utf8")
    const line = contents
        .split("\n")
        .find((entry) => entry.includes("nothing applied, queue retained whole"))
    assert.ok(line, "the settlement event reached the log file")
    return { line: line as string, state, contents }
}

function errorMessageField(line: string): string {
    const marker = "errorMessage="
    const at = line.indexOf(marker)
    assert.notEqual(at, -1, "the serialized line carries an errorMessage field")
    return line.slice(at + marker.length)
}

// ---------------------------------------------------------------------------
// C4 · §7.4 item 1 — the cause survives serialization
// ---------------------------------------------------------------------------

describe("CP-ctx-057 C4 — queue-failure diagnostics through the real logger", () => {
    it("emits the exception message, and keeps every field the event already had", async () => {
        const { line } = await settleAndReadLine(new CompressionGraphError("duplicate block id", 3))

        // The event name and the four existing fields are unchanged.
        assert.match(line, /nothing applied, queue retained whole/)
        assert.match(line, /\bstage=commit\b/)
        assert.match(line, /\battempted=\[1,2\]/)
        assert.match(line, /\bretained=\[1,2\]/)
        assert.match(line, /\bgeneration=\d+/)

        // The existing `error` field is PRESERVED, not replaced. Asserting this is what
        // distinguishes "added a field" from "swapped one field for another".
        assert.match(line, /error=\{"blockId":3,"name":"CompressionGraphError"\}/)

        // The repair itself.
        assert.equal(errorMessageField(line), "duplicate block id (block b3)")
    })

    it("NEGATIVE CONTROL: the pre-existing `error` field genuinely cannot carry the cause", async () => {
        // This is the defect stated as an assertion. `Error.prototype.message` is
        // non-enumerable, so JSON.stringify omits it — the serialized `error=` object holds
        // only the two own assignments the constructor made. If this ever fails, the
        // platform changed and C4's rationale needs re-deriving, not its code.
        const { line } = await settleAndReadLine(new CompressionGraphError("duplicate block id", 3))
        const errorObject = line.match(/error=(\{[^}]*\})/)?.[1]
        assert.ok(errorObject, "the object-valued error field is present")
        assert.equal(
            errorObject.includes("duplicate block id"),
            false,
            "the cause is absent from the object field — which is why errorMessage exists",
        )
    })

    // -----------------------------------------------------------------------
    // §7.4 item 2 — non-Error throws, and the formatter's own failure guard
    // -----------------------------------------------------------------------

    it("uses the string value of a non-Error throw", async () => {
        const { line } = await settleAndReadLine("boom")
        assert.equal(errorMessageField(line), "boom")
    })

    it("falls back to a fixed value when the thrown value's own conversion throws", async () => {
        const hostile = {
            toString() {
                throw new Error("conversion refused")
            },
        }
        const { line } = await settleAndReadLine(hostile)
        assert.equal(errorMessageField(line), "Unprintable thrown value")
        // The guard exists so settlement cannot acquire a second failure; prove settlement
        // still completed rather than merely that the string is right.
        assert.match(line, /nothing applied, queue retained whole/)
    })

    // -----------------------------------------------------------------------
    // §7.4 item 3 — the cap bounds volume
    // -----------------------------------------------------------------------

    it("truncates an over-limit message to exactly 1024 UTF-16 units and drops the tail", async () => {
        const UNIQUE_SUFFIX = "ZZ_UNIQUE_TAIL_MARKER_9f3a"
        const oversized = "A".repeat(2000) + UNIQUE_SUFFIX
        const { line } = await settleAndReadLine(new Error(oversized))
        const value = errorMessageField(line)

        assert.equal(value.length, 1024, "exactly the cap, marker included")
        assert.ok(value.endsWith("…[truncated]"), "carries the explicit truncation marker")
        assert.equal(
            value.includes(UNIQUE_SUFFIX),
            false,
            "content past the cap is gone — length alone could not show this",
        )
    })

    it("leaves an at-limit message untouched, so the cap is a boundary and not a rewrite", async () => {
        // Discriminates the truncation branch from an unconditional slice: a message that
        // exactly fills the cap must pass through whole, with no marker.
        const atLimit = "B".repeat(1024)
        const { line } = await settleAndReadLine(new Error(atLimit))
        const value = errorMessageField(line)
        assert.equal(value.length, 1024)
        assert.equal(value.includes("…[truncated]"), false, "no marker at the boundary")
    })

    // -----------------------------------------------------------------------
    // §7.4 item 4 — no stack reaches the log
    // -----------------------------------------------------------------------

    it("serializes the message only, never the stack", async () => {
        const err = new CompressionGraphError("duplicate block id", 3)
        const stack = String(err.stack ?? "")
        assert.ok(stack.includes("at "), "PRECONDITION: this Error really does carry a stack")

        const { line } = await settleAndReadLine(err)
        assert.equal(line.includes("at "), false, "no stack frame reached the serialized line")
        assert.equal(line.includes(".stack"), false)
        assert.equal(errorMessageField(line), "duplicate block id (block b3)")
    })

    // -----------------------------------------------------------------------
    // §7.4 item 5 — settlement behaviour is untouched
    // -----------------------------------------------------------------------

    it("changes no settlement state: the queue is retained whole and the acts still fire", async () => {
        const home = freshHome()
        const sess = "ses_cp057_state"
        const logger = new Logger(true).forSession(sess)
        const state = stagedState()

        const seqsBefore = state.stagedOps.map((op) => op.seq)
        const statsBefore = JSON.stringify(state.stats)
        const baselineBefore = JSON.stringify(state.contextAwareness.postManagementBaseline ?? null)
        const generationBefore = state.managementActivityGeneration

        settleFailedManagementAttempt(state, logger as any, {
            stage: "overflow-commit",
            error: new CompressionGraphError("duplicate block id", 3),
        })
        await flushLogs()

        assert.deepEqual(state.stagedOps.map((op) => op.seq), seqsBefore, "queue retained whole")
        assert.equal(JSON.stringify(state.stats), statsBefore, "stats untouched")
        assert.equal(
            JSON.stringify(state.contextAwareness.postManagementBaseline ?? null),
            baselineBefore,
            "baseline untouched",
        )
        assert.equal(state.managementActivityGeneration, generationBefore, "generation untouched")

        // The settlement acts themselves are unchanged by C4.
        assert.equal(state.lastManagementSucceeded, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.persistPending, true)
    })
})
