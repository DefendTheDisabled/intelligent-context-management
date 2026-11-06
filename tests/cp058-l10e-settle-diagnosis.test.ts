/**
 * CP-ctx-058 L10e item 1 — the refusal's DIAGNOSIS must reach the operator log at every site.
 *
 * THE DEFECT L10d LEFT. L10d moved the exact diagnosis off `Error.message` (now the agent's plain
 * instruction) and onto an own `detail` property, and rehomed it for the operator at ONE place:
 * `execute.ts`'s commit catch, via a bespoke `logger.warn("Management commit refused", …)`.
 *
 * Every settlement site — six call sites across five stages — reaches the operator through
 * `settleFailedManagementAttempt`, which composes `errorMessage` with `queueFailureErrorMessage`,
 * which read `error.message`. So after L10d that field published the AGENT's instruction and the
 * diagnosis reached nobody. On the overflow-preflight path, which has no bespoke warn beside it,
 * the operator was left with `opCount=N` and nothing about why.
 *
 * AND THE `error` FIELD CANNOT COVER IT — which is what makes the primitive load-bearing rather
 * than merely tidy. `Logger.formatData` sends an object through `JSON.stringify` and drops it
 * ENTIRELY at 50 characters or more, with no truncation and no marker. `detail` is an own
 * enumerable property, so adding it grew that serialization from 44 to 204 characters and took
 * the key past the gate. §B asserts the absence of `error=` for exactly that reason: if the
 * object were still emitted, the diagnosis would appear in the line ANYWAY and §B's main
 * assertion would pass without the fix.
 *
 * WHERE EACH LEAF MEASURES, and why it is not arbitrary:
 *
 *   §A  premise — a REAL refusal, from a real staged batch, carrying a real diagnosis.
 *   §B  THE DISCRIMINATOR, at the overflow-commit settle (now the v2 floor's), read back from a file the
 *       REAL `Logger` wrote. Nothing short of the written bytes proves survival of `formatData`.
 *   §C  the same property at the commit settle the agent's own `execute-management` takes.
 *       Asserted on the captured field rather than on written bytes: the fixture owns that
 *       path's logger, and survival through `formatData` is a property of the string being a
 *       primitive — established once, in §B, rather than restated.
 *   §D  CONTROL — an ordinary error with no `detail` still logs its own message, so the change
 *       is an added preference and not a replaced channel.
 */

import { describe, it, after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { Logger, flushLogs, __resetSessionLogState } from "../lib/logger.js"
import { resetLogRootForTests } from "../lib/log-root.js"
import { settleFailedManagementAttempt } from "../lib/state/staged-queue.js"
import { createSessionState } from "../lib/state/state.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { deriveOutputAuthorityCandidate } from "../lib/state/exact-candidate-topology.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    OPERATOR_ONLY_DIAGNOSIS,
    stageBodylessSiblingRefusal,
} from "./cp058-l10e-bodyless-sibling.js"

const createdHomes: string[] = []
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME

/** Point the real `Logger` at a fresh temp config home — it resolves the root in its ctor. */
function freshHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "icm-l10e-"))
    createdHomes.push(dir)
    process.env.XDG_CONFIG_HOME = dir
    // The process resolves its log root once (CP-ctx-072 D2); re-resolve here.
    resetLogRootForTests()
    return dir
}

/** The unscoped logger's flat daily file — the same rule `getLogFilePath` applies. */
function flatLogPath(home: string): string {
    const date = new Date().toISOString().split("T")[0]
    return join(home, "opencode", "logs", "icm", "daily", `${date}.log`)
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
            /* best-effort */
        }
    }
})

describe("CP-ctx-058 L10e §A — the premise: a real batch really refuses", () => {
    it("FIXTURE GUARD: the production valuer raises the operator diagnosis, not a test double", async () => {
        const f = await stageBodylessSiblingRefusal()
        const op: any = f.state.stagedOps.at(-1)
        const derived: any = deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op)
        const valuer = createCertifiedSiblingValuer(f.state, f.raw)

        let raised: any = null
        try {
            valuer(derived.topology.outputEffects)
        } catch (error) {
            raised = error
        }

        assert.ok(raised, "fixture: the certified closure must refuse — nothing below has a subject")
        assert.match(
            String(raised.detail),
            new RegExp(OPERATOR_ONLY_DIAGNOSIS),
            `fixture: the refusal carries the operator diagnosis, got: ${raised.detail}`,
        )
        // The split itself, asserted at its source: what the agent reads must NOT contain the
        // operator's vocabulary, or the leaves below could not tell the two channels apart.
        assert.doesNotMatch(
            String(raised.message),
            new RegExp(OPERATOR_ONLY_DIAGNOSIS),
            "fixture: the agent text must not carry the diagnosis, or §B discriminates nothing",
        )
    })
})

describe("CP-ctx-058 L10e §B — THE DISCRIMINATOR: the written log line carries the diagnosis", () => {
    it("the overflow-commit settle publishes the diagnosis through the REAL Logger", async () => {
        const f = await stageBodylessSiblingRefusal()
        const home = freshHome()
        const logger = new Logger(true, "off")

        // ICM 3.x: the autonomous path is the v2 floor, which settles a refused tier-zero offer
        // with exactly this call (`host/v2/floor.ts`, `stage: "overflow-commit"`, the offer's
        // operation seqs as `attempted`). v1's `applyQueueOnOverflowPreflight`, which this case
        // drove, was removed from this line. The refusal itself is the REAL one from leaf A's
        // production valuer, so the written line still measures the shared primitive end to end.
        const op: any = f.state.stagedOps.at(-1)
        const derived: any = deriveOutputAuthorityCandidate(buildRawMessageIndex(f.raw), op)
        let refusal: unknown = null
        try {
            createCertifiedSiblingValuer(f.state, f.raw)(derived.topology.outputEffects)
        } catch (error) {
            refusal = error
        }
        assert.ok(refusal, "premise: the production valuer must refuse this batch")
        settleFailedManagementAttempt(f.state, logger as any, { stage: "overflow-commit", error: refusal,
            attempted: f.state.stagedOps.map((staged) => staged.seq) })

        await flushLogs()
        const written = readFileSync(flatLogPath(home), "utf8")
        const line = written
            .split("\n")
            .find((candidate) => candidate.includes("Queue execution failed"))

        // POSITIVE CONTROL FIRST. Every assertion below is about the CONTENT of this line; an
        // absent file or an unwritten event would make them vacuous rather than failing.
        assert.ok(line, `the settlement event must have been written; file was:\n${written}`)
        assert.match(line, /stage=overflow-commit/, "the line must be the overflow-commit settle")
        assert.match(line, /errorMessage=/, "the line must carry the primitive cause field")

        // THE PROPERTY. Read from the bytes `Logger.write` composed, so this establishes survival
        // through `formatData` and not merely the return of a helper.
        assert.match(
            line,
            new RegExp(OPERATOR_ONLY_DIAGNOSIS),
            "the operator must be able to read WHY the batch refused, from this line alone",
        )

        // AND THE OTHER CHANNEL IS GENUINELY CLOSED — which is why the assertion above is a
        // measurement rather than a coincidence. `formatData` drops an object whose JSON reaches
        // 50 characters, and the error's own serialization is far past that, so if this key were
        // present the diagnosis would be in the line regardless of the field under test.
        assert.doesNotMatch(
            line,
            /\berror=/,
            "the serialized error object must still be dropped, or §B proves nothing",
        )
    })
})

describe("CP-ctx-058 L10e §C — the commit settle the agent's own execute takes", () => {
    it("`execute-management`'s refusal settles with the diagnosis, not the agent's instruction", async () => {
        const f = await stageBodylessSiblingRefusal()
        f.events.length = 0

        await assert.rejects(
            () => f.execute() as Promise<unknown>,
            "premise: the real tool must refuse this batch",
        )

        const settled = f.events.find(
            (e: any) => e.level === "error" && String(e.message).includes("Queue execution failed"),
        )
        assert.ok(settled, "premise: the commit stage must have settled the failed attempt")
        assert.equal(settled.fields.stage, "commit")
        assert.match(
            String(settled.fields.errorMessage),
            new RegExp(OPERATOR_ONLY_DIAGNOSIS),
            "the shared settlement field must carry the diagnosis at THIS site too — a fix at " +
                "one settlement site and not the others is the defect this item repairs",
        )
    })
})

describe("CP-ctx-058 L10e §D — CONTROL: the ordinary error path is unchanged", () => {
    it("an error with no `detail` still logs its own message", () => {
        // An added PREFERENCE, not a replaced channel: every failure that never adopted L10d's
        // split — the compression graph, currency resolution, persistence — must keep publishing
        // exactly what it published before.
        const state: any = createSessionState()
        const events: any[] = []
        const logger: any = {
            debug() {},
            info() {},
            warn() {},
            error(message: string, fields: any) {
                events.push({ message, fields })
            },
        }

        settleFailedManagementAttempt(state, logger, {
            stage: "prepare",
            error: new Error("an ordinary failure with no detail"),
        })

        assert.equal(events.length, 1)
        assert.equal(events[0].fields.errorMessage, "an ordinary failure with no detail")
    })

    it("a non-string `detail` does not displace the message", () => {
        // The read is structural, so it must not be fooled by an unrelated property that happens
        // to be named `detail` — a number, an object, or an empty string is not operator text.
        const state: any = createSessionState()
        const events: any[] = []
        const logger: any = {
            debug() {},
            info() {},
            warn() {},
            error(message: string, fields: any) {
                events.push({ message, fields })
            },
        }

        for (const detail of [42, { nested: "value" }, ""]) {
            const error: any = new Error("the message still governs")
            error.detail = detail
            settleFailedManagementAttempt(state, logger, { stage: "commit", error })
        }

        assert.deepEqual(
            events.map((e) => e.fields.errorMessage),
            ["the message still governs", "the message still governs", "the message still governs"],
        )
    })
})
