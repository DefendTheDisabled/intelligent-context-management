/**
 * T-HELP (CP-ctx-074 2.12, C-27, S03): `/icm help` names every subcommand the dispatcher routes,
 * each listed one reaches its own handler through the operator's handled set, and the text
 * states 3.x's undo, sweep, compaction and switch-off behaviour instead of v1's journal-era
 * claims. The sweep claim is also checked against the behaviour on Core's fake: Core binds an
 * `operator` author to the newest finished row and a revert removes records with their author
 * row (CP-ocp-097 3.7). The undo and compaction claims rest on the same rule, exercised through
 * ICM's policy view in `host-v2-records.test.ts` (successive reverts; T-PV-9's revert past a
 * compaction).
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createCommandExecuteHandler } from "../lib/hooks"
import { formatHelpMessage } from "../lib/commands/help"
import { ICM_CLI_COMMANDS, cliOnlyCommandMessage } from "../lib/commands/types"
import { runNativeCommand } from "../lib/host/v2/operator"
import { runNativeSweep } from "../lib/host/v2/sweep"
import { createSessionState } from "../lib/state"
import { harness, row } from "./host-v2-services-fixture"

/** The slash subcommands 3.x routes: v1's four (2.12). M3d adds `import` with its route. */
const ROUTED = ["help", "context", "stats", "sweep"]

const listed = () => [...formatHelpMessage().matchAll(/^ {2}\/icm (\S+)/gm)].map((match) => match[1])
/** The help's prose with its line wrapping undone, so a claim is checked as one sentence. */
const prose = () =>
    formatHelpMessage()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ")

function dispatcher() {
    const notes: Array<{ title: string; body: string }> = []
    const log: any = { forSession: () => log, info() {}, debug() {}, warn() {}, error() {} }
    const config = deepCloneConfig(defaultConfig)
    config.commands.enabled = true
    const state = createSessionState()
    const handler = createCommandExecuteHandler(
        {
            client: { session: { note: async (input: any) => { notes.push(input) } } },
            getState: () => state,
            readMessages: async () => [],
            sweep: async () => "swept",
        },
        log,
        config,
    )
    const outcome = async (args: string) => {
        try {
            await handler({ command: "icm", sessionID: SESSION, arguments: args }, { parts: [] })
            return "returned"
        } catch (error) {
            return (error as Error).message
        }
    }
    return { handler, notes, outcome }
}

test("T-HELP: /icm help names exactly the subcommands the dispatcher routes, and each reaches its own handler", async () => {
    assert.deepEqual(listed(), ROUTED, "every routed subcommand is listed, in order, and nothing else")
    const d = dispatcher()
    for (const name of ROUTED) {
        assert.equal(await d.outcome(name), `__ICM_${name.toUpperCase()}_HANDLED__`, `${name} reaches its own handler`)
        // The operator's handled set accepts the sentinel; an unknown one would throw out of the command.
        await runNativeCommand(d.handler, SESSION, name)
    }
    assert.equal(d.notes.filter((note) => note.title === "ICM · Commands").length, 2, "help wrote the help note twice")
    // Control: an unlisted word is not routed; it falls back to the help.
    assert.equal(await d.outcome("bogus"), "__ICM_HELP_HANDLED__")
    assert.equal(await d.outcome(""), "__ICM_HELP_HANDLED__")
    // The channel split: CLI-only commands are refused with v1's text and never listed.
    for (const name of ICM_CLI_COMMANDS) {
        assert.equal(listed().includes(name), false, name)
        const reports: string[] = []
        await runNativeCommand(d.handler, SESSION, name, async (_session, text) => { reports.push(text) })
        assert.deepEqual(reports, [cliOnlyCommandMessage(name)], name)
    }
})

test.todo("T-HELP (M3d): /icm help names import; /icm import's dry run and --apply reach import.ts")

test("T-HELP: the help states 3.x's undo, sweep, compaction and switch-off behaviour, and none of v1's retired claims", () => {
    const text = prose()
    for (const claim of [
        "/undo removes management (compress, prune, extract-distill, /icm sweep) applied after the point you undo to, and keeps management applied before it.",
        "A sweep belongs to the newest finished message when it ran, so /undo back past that message removes the sweep.",
        "ICM replaces OpenCode's compaction in the sessions it manages, so /compact is disabled there.",
        'To use compaction instead, turn ICM off: remove it from your plugin list, add "-icm" to a project\'s plugin list, or set "enabled": false in icm.jsonc.',
        "Each managed session moves to compaction at its next use; turning ICM back on returns the session to ICM at its next use.",
        "Compaction keeps earlier management recorded, and /undo back past a compaction restores it.",
    ]) {
        assert.ok(text.includes(claim), claim)
    }
    for (const retired of ["coarse undo", "journal", "Full compaction retires", "undo history", "After your next message"]) {
        assert.equal(text.includes(retired), false, `retired v1 claim: ${retired}`)
    }
})

test("T-HELP behaviour: a sweep belongs to the newest finished message; /undo past newer messages keeps it, past that message removes it", async () => {
    const h = await harness()
    const live = async () =>
        (await h.core.domain.view(SESSION, { presented: false, bodies: true })).records.find(
            (entry: any) => !entry.retired && entry.record?.target?.callID === "call_read",
        ) as any
    try {
        await h.prepare()
        const newest = Math.max(...h.core.drive.snapshot().rows.map((entry) => entry.seq))
        const report = await runNativeSweep({
            sessionID: SESSION,
            live: h.owner.sessions.get(SESSION)!.policy!,
            args: [],
            config: h.config,
            logger: h.logger,
            workingDirectory: "C:/repo",
            bridge: h.services.toolBridge,
        })
        assert.match(report, /Swept 1 tool\(s\)/)
        const swept = await live()
        assert.ok(swept, "the sweep's record is live")
        assert.equal(swept.authorSeq, newest, "Core bound the operator author to the newest finished message")
        const later = h.core.drive.snapshot().clock + 1
        h.core.drive.append(row(later, "later", "user", { text: "a newer message" }))
        await h.core.drive.revert(later)
        assert.ok(await live(), "undoing only newer messages keeps the sweep")
        await h.core.drive.revert(newest)
        assert.equal(await live(), undefined, "undoing back past its message removes the sweep")
    } finally {
        await h.close()
    }
})
