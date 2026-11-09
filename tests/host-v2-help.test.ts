/**
 * T-HELP (CP-ctx-074 2.12, C-27, S03): `/icm help` names every subcommand the dispatcher routes,
 * each listed one reaches its own handler through the operator's handled set, and the text
 * states 3.x's undo, sweep, compaction and switch-off behaviour instead of v1's journal-era
 * claims.
 *
 * The undo claim is Core's record lifecycle (CP-ocp-097 3.7): management goes with the message it
 * is attached to. The sweep's attachment is checked here on Core's fake, against rival rules (the
 * newest raw row, an unfinished reply, a user-only note). The overflow-applied queue uses Core's
 * `preparation` author, the same predicate pinned to the loaded tail (C0 `acf-context-types.d.ts`
 * Author; `lib/host/v2/floor.ts` compiles its batch with it); its undo is exercised in
 * `host-v2-floor.test.ts` (FLAG C undo, exact and degraded). Execute's tool-call attachment and the
 * compaction claim are exercised through ICM's policy view in `host-v2-records.test.ts`
 * (successive reverts; T-PV-9) and `host-v2-part2.test.ts` (handover, return, revert past it).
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

/** The slash subcommands 3.x routes: v1's four (2.12) and M3d's `import` (2.15). */
const ROUTED = ["help", "context", "stats", "sweep", "import"]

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
            importV1: async (_session: string, args: string[]) => { imports.push(args); return "imported" },
        },
        log,
        config,
    )
    const imports: string[][] = []
    const outcome = async (args: string) => {
        try {
            await handler({ command: "icm", sessionID: SESSION, arguments: args }, { parts: [] })
            return "returned"
        } catch (error) {
            return (error as Error).message
        }
    }
    return { handler, notes, outcome, imports }
}

type Services = Awaited<ReturnType<typeof harness>>
const sweep = (h: Services, args: string[]) =>
    runNativeSweep({ sessionID: SESSION, live: h.owner.sessions.get(SESSION)!.policy!, args, config: h.config,
        logger: h.logger, workingDirectory: "C:/repo", bridge: h.services.toolBridge })
/** The sweep's live record for the fixture's one swept output. */
const swept = async (h: Services) =>
    (await h.core.domain.view(SESSION, { presented: false, bodies: true })).records.find(
        (entry: any) => !entry.retired && entry.record?.target?.callID === "call_read",
    ) as any

test("T-HELP: /icm help names exactly the supported subcommands, and each reaches its own handler", async () => {
    assert.deepEqual(listed(), ROUTED, "every supported subcommand is listed, in order, and nothing else")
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

test("T-HELP: /icm import forwards the dry run and --apply to the converter, and its help names both", async () => {
    // The converter's own behaviour (dry run writes nothing; --apply converts once) is M3d's T-IMPORT,
    // tests/v1-import-host.test.ts and tests/v1-import-apply.test.ts.
    const d = dispatcher()
    assert.equal(await d.outcome("import"), "__ICM_IMPORT_HANDLED__")
    assert.equal(await d.outcome("import --apply packet.json"), "__ICM_IMPORT_HANDLED__")
    assert.deepEqual(d.imports, [[], ["--apply", "packet.json"]], "the arguments reach the converter unchanged")
    assert.equal(d.notes.at(-1)?.body, "imported", "the converter's report is the note")
    assert.ok(prose().includes("/icm import [--apply] [<packet>] Convert this session's v1 ICM state (dry run unless --apply); create the packet with scripts/v2/v1-import-extract.ts"))
})

test("T-HELP: the help states 3.x's undo, sweep, compaction and switch-off behaviour, and none of v1's retired claims", () => {
    const text = prose()
    for (const claim of [
        "/undo removes management (compress, prune, extract-distill, /icm sweep) together with the message it is attached to; management attached to messages you keep stays.",
        "Edits that execute-management applies attach to its tool call.",
        "A sweep attaches to the newest stored message that is not an unfinished reply or a user-only note; queued edits that overflow protection applies attach to the newest such message the request had loaded.",
        "Undo through the attached message to remove them.",
        "ICM replaces OpenCode's compaction in the sessions it manages, so /compact is disabled there.",
        'To use compaction instead, turn ICM off: remove every ICM plugin entry (and any auto-discovered installation), add "-icm" to a project\'s plugin list, or set "enabled": false in icm.jsonc; then restart OpenCode so it loads the change.',
        "Each managed session moves to compaction at its next use, though an unfinished reply can defer it.",
        "If OpenCode cannot confirm the switch-off, the session stays managed.",
        'Check any status notice for the cause, or restore a working ICM installation and set "enabled": false.',
        "Turning ICM back on returns the sessions it accepts at their next use.",
        "Compaction keeps earlier management recorded, and /undo back past a compaction restores it.",
    ]) {
        assert.ok(text.includes(claim), claim)
    }
    // v1's journal-era claims, and this slice's earlier time-based undo wording (review F1).
    for (const retired of ["coarse undo", "journal", "Full compaction retires", "undo history", "After your next message",
        "applied after the point", "newest finished message"]) {
        assert.equal(text.includes(retired), false, `retired claim: ${retired}`)
    }
})

test("T-HELP behaviour: a sweep attached to a completed reply stays when newer messages are undone and goes with its own", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const tail = h.core.drive.snapshot().rows.at(-1)!
        assert.equal(tail.message.type, "assistant", "control: the fixture ends on a completed reply")
        assert.match(await sweep(h, []), /Swept 1 tool\(s\)/)
        assert.equal((await swept(h)).authorSeq, tail.seq, "attached to the completed reply")
        const later = h.core.drive.snapshot().clock + 1
        h.core.drive.append(row(later, "later", "user", { text: "a newer message" }))
        await h.core.drive.revert(later)
        assert.ok(await swept(h), "undoing only newer messages keeps the sweep")
        await h.core.drive.revert(tail.seq)
        assert.equal(await swept(h), undefined, "undoing its message removes the sweep")
    } finally {
        await h.close()
    }
})

test("T-HELP behaviour: a sweep attaches past an unfinished reply and a user-only note to the newest other message (review F3)", async () => {
    const h = await harness()
    try {
        await h.prepare()
        // Rival rules: the newest raw row (the note), an unfinished reply, or the newest completed
        // reply would each attach elsewhere; only Core's predicate names the user message.
        const user = row(h.core.drive.snapshot().clock + 1, "newer", "user", { text: "a newer request" })
        h.core.drive.append(user)
        const running = row(h.core.drive.snapshot().clock + 1, "running", "assistant", { content: [{ type: "text", text: "working" }] })
        ;(running.message as any).time = { created: running.seq * 100 }
        h.core.drive.append(running)
        const note = row(h.core.drive.snapshot().clock + 1, "receipt", "synthetic", {
            description: "ICM · Queued prune", text: "receipt", metadata: { acf: { userOnly: true } } })
        h.core.drive.append(note)
        assert.match(await sweep(h, ["1"]), /Swept the last 1 tool/)
        assert.equal((await swept(h)).authorSeq, user.seq, "attached to the user message")
        await h.core.drive.revert(running.seq)
        assert.ok(await swept(h), "undoing the unfinished reply and the note keeps the sweep")
        await h.core.drive.revert(user.seq)
        assert.equal(await swept(h), undefined, "undoing its message removes the sweep")
    } finally {
        await h.close()
    }
})
