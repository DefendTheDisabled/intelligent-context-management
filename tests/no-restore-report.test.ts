import { describe, it, before } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { WithParts } from "../lib/state/types.js"

// ================================================================
// CP-038 §14 — the no-restore-report assertion, realized.
//
// DD-60 cut the source-fidelity evidence subsystem and originally named a
// restore-time check for the host's `[Old tool result content cleared]` literal
// as its replacement. The 2026-08-25 user ruling confirmed the cut with NO
// replacement. §14 states the resulting obligation as prose:
//
//   "assert that no restore path emits a result string, notice, or injection of
//    any kind, and that no code scans a restored set for the host's
//    `[Old tool result content cleared]` literal. Calibrate the assertion rather
//    than resting on silence: a restored set CONTAINING the literal and one
//    WITHOUT it must produce identical model-visible output — resemblance is what
//    tests discrimination. The literal's only legitimate occurrence in `lib/` is
//    overflow projection accounting, a different concern that must stay off the
//    restore path."
//
// It was prose only. This file is that assertion.
//
// WHY IT NEEDS TO BE EXECUTABLE. The gap survived a full implementation wave
// precisely because two SOURCE COMMENTS asserted the check existed. Prose — in a
// CP or in a comment — cannot fail. Only a test discriminates, and only a test
// with a positive control discriminates in both directions: every negative claim
// below is paired with a case that MUST find what it looks for.
// ================================================================

const HOST_CLEARED_LITERAL = "[Old tool result content cleared]"
// Same role, same position, different bytes. The comparison substitutes this back
// in, so any DIFFERENCE beyond the substitution is ICM having branched on the literal.
const NEUTRAL_OUTPUT = "[ordinary tool output text .....]"

let createSessionState: any
let applyManagement: any
let defaultConfig: any
let deepCloneConfig: any

function fakeLogger(): any {
    const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
    l.forSession = () => l
    return l
}

before(async () => {
    ;({ createSessionState } = await import("../lib/state/state.js"))
    ;({ applyManagement } = await import("../lib/messages/apply-management.js"))
    ;({ defaultConfig, deepCloneConfig } = await import("../lib/config.js"))
})

const config = () => deepCloneConfig(defaultConfig)

/** A real user message. A partless message is treated as ignored (F-17's lesson). */
function userMessage(id: string, text: string): WithParts {
    return {
        info: { id, sessionID: "ses_nrr", role: "user", time: { created: 1000 } },
        parts: [{ id: `prt_${id}`, sessionID: "ses_nrr", messageID: id, type: "text", text }],
    } as any
}

/** An assistant message carrying one completed tool output whose text is caller-chosen. */
function assistantWithToolOutput(id: string, callID: string, output: string): WithParts {
    return {
        info: { id, sessionID: "ses_nrr", role: "assistant", time: { created: 2000 } },
        parts: [
            {
                id: `prt_${id}`,
                sessionID: "ses_nrr",
                messageID: id,
                type: "tool",
                callID,
                tool: "read",
                state: {
                    status: "completed",
                    input: { filePath: "/tmp/f" },
                    output,
                    time: { start: 1, end: 2 },
                },
            },
        ],
    } as any
}

/**
 * A session that has just had a compression UNDONE: the record is gone from the
 * journal, so replay no longer omits the messages it covered and they re-appear.
 * That re-appearance IS the restore — undo is implicit, by replay skip.
 */
function restoredSession(): any {
    const state = createSessionState()
    state.sessionId = "ses_nrr"
    // The floor and journal are empty: nothing is omitted any more. The previously
    // compressed message is therefore restored into the model-visible set.
    state.compressSummaries = []
    state.manage.messageIds = new Set<string>()
    return state
}

/** The model-facing bytes `applyManagement` leaves behind. */
const rendered = (messages: WithParts[]): string => JSON.stringify(messages)

/** Build + transform a restored set whose tool output carries `output`. */
function renderRestoredSet(output: string): string {
    const messages = [
        userMessage("u1", "the objective"),
        assistantWithToolOutput("a1", "call-1", output),
        userMessage("u2", "previously compressed, now restored"),
    ]
    applyManagement(restoredSession(), fakeLogger(), config(), messages)
    return rendered(messages)
}

describe("CP-038 §14 — a restore reports nothing (DD-60 replacement confirmed cut)", () => {
    it("a restored set WITH the host literal renders identically to one WITHOUT it", () => {
        const withLiteral = renderRestoredSet(HOST_CLEARED_LITERAL)
        const withNeutral = renderRestoredSet(NEUTRAL_OUTPUT)

        // CONTROL 1 — the literal actually reached model-visible output. Without this
        // the equality below could hold because the fixture never carried it at all.
        assert.notEqual(
            withLiteral,
            withNeutral,
            "fixture never carried the literal into model-visible output — the test would prove nothing",
        )
        assert.ok(
            withLiteral.includes(HOST_CLEARED_LITERAL),
            "control: the literal must be present in the rendered set",
        )

        // CONTROL 2 — the restore actually happened: the previously compressed message
        // is present in both renders. A fixture that omitted it would test nothing.
        for (const [name, out] of [
            ["withLiteral", withLiteral],
            ["withNeutral", withNeutral],
        ] as const) {
            assert.ok(
                out.includes("previously compressed, now restored"),
                `${name}: the restored message must be model-visible`,
            )
        }

        // THE ASSERTION. Substituting the literal back to the neutral text makes the two
        // renders byte-identical — so ICM emitted no result string, notice, or injection
        // on account of the literal, and did not branch on it in any way.
        assert.equal(
            withLiteral.split(HOST_CLEARED_LITERAL).join(NEUTRAL_OUTPUT),
            withNeutral,
            "the restore path branched on the host's cleared-content literal",
        )
    })
})

describe("CP-038 §14 — no code scans a restored set for the host literal", () => {
    const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib")

    function tsFiles(dir: string): string[] {
        const out: string[] = []
        for (const entry of readdirSync(dir)) {
            const full = path.join(dir, entry)
            if (statSync(full).isDirectory()) out.push(...tsFiles(full))
            else if (entry.endsWith(".ts")) out.push(full)
        }
        return out
    }

    /**
     * Strip line and block comments. The two surviving occurrences of the literal in
     * `lib/` are deliberately-preserved CORRECTIVE RECORDS in comments (`fingerprints.ts`,
     * `types.ts`) stating that the check does not exist. Those must stay; an executable
     * occurrence must not appear. Discriminating the two is the whole job here.
     */
    const stripComments = (source: string): string =>
        source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "")

    const files = tsFiles(LIB)

    it("CONTROL: the scan reaches the source tree and the comment-stripper discriminates", () => {
        assert.ok(files.length > 20, `expected a populated lib/ scan, found ${files.length} files`)

        // Positive: the literal's one legitimate home survives stripping (a real const).
        const overflow = files.find((f) => f.endsWith(path.join("messages", "overflow-protection.ts")))
        assert.ok(overflow, "the scan must include overflow-protection.ts")
        assert.ok(
            stripComments(readFileSync(overflow!, "utf8")).includes(HOST_CLEARED_LITERAL),
            "control: the literal must survive stripping where it is executable code",
        )

        // Negative: a comment-only occurrence does NOT survive stripping. Without this the
        // assertion below could pass because the stripper deletes everything.
        const fingerprints = files.find((f) => f.endsWith(path.join("state", "fingerprints.ts")))
        assert.ok(fingerprints, "the scan must include fingerprints.ts")
        const fingerprintsSource = readFileSync(fingerprints!, "utf8")
        assert.ok(
            fingerprintsSource.includes(HOST_CLEARED_LITERAL),
            "control: fingerprints.ts carries the literal in its corrective comment",
        )
        assert.ok(
            !stripComments(fingerprintsSource).includes(HOST_CLEARED_LITERAL),
            "control: the stripper must remove a comment-only occurrence",
        )
    })

    it("overflow projection accounting is the literal's ONLY executable occurrence", () => {
        const executable = files.filter((f) => stripComments(readFileSync(f, "utf8")).includes(HOST_CLEARED_LITERAL))
        assert.deepEqual(
            executable.map((f) => path.relative(LIB, f)),
            [path.join("messages", "overflow-protection.ts")],
            "the literal must stay off every path but overflow projection accounting",
        )
    })

    it("no restore-result surface exists for a report to occupy", () => {
        // The calibrated search from the Wave-1 finding. Undo is implicit, by replay skip;
        // nothing emits a string at the moment of restoration.
        const surfaceNames = /restoreResult|restoreString|undoResult|restoreNotice|reportRestore/
        const carriers = files.filter((f) => surfaceNames.test(readFileSync(f, "utf8")))
        assert.deepEqual(carriers.map((f) => path.relative(LIB, f)), [], "a restore-result surface appeared")

        // CONTROL: the same instrument, over the same corpus, finds a symbol that DOES
        // exist — so the empty result above is a fact about the code, not about the search.
        const control = files.filter((f) => /replayCompressionJournal/.test(readFileSync(f, "utf8")))
        assert.ok(control.length > 0, "control: the scan must find the replay entry point that performs the restore")
    })
})
