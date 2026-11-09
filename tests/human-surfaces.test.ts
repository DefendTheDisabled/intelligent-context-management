import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createSessionState } from "../lib/state/state.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { buildUnrenderableBlocksWarning } from "../lib/state/compress-journal.js"
import { analyzeTokens, handleContextCommand } from "../lib/commands/context.js"
import { handleStatsCommand } from "../lib/commands/stats.js"
import { handleHelpCommand } from "../lib/commands/help.js"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { seedCurrentLegacyBlocks, seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"
import { witnessNativeForkUnit } from "./host-v2-fork-unit-fixture.js"
import { saveSessionState } from "./v1-sidecar-save.js"

const logger: any = { debug() {}, info() {}, warn() {}, error() {} }

function message(id: string, role: "user" | "assistant", created: number, parts: any[]): any {
    return {
        info: {
            id,
            role,
            time: { created },
            ...(role === "user"
                ? { agent: "build", model: { providerID: "test", modelID: "test" } }
                : { agent: "build", tokens: { input: 500, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
        },
        parts,
    }
}

function exactRecord(): any {
    return {
        kind: "exact-compress",
        authoredKey: {
            messageOrdinal: 1,
            messageCreatedAt: 20,
            messageId: "commit",
            partIndex: 0,
            partId: "commit-part",
            callId: "call-compress",
        },
        selectedSourceMessageIds: ["source"],
        removableMessageIds: [],
        omittedMessageIds: ["source", "absent-history"],
        retainedMessageIds: [],
        marginallyNewlyOmittedMessageIds: [],
        outputEffects: [],
        createdBlockId: 1,
        anchorMessageId: "absent-anchor",
        storedSummary: "summary",
        consumedBlocks: [],
        preserveEvidence: [],
        commit: {
            kind: "tool-call",
            messageId: "commit",
            partId: "commit-part",
            callId: "call-compress",
        },
        originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
        forkLineage: [],
        recordIntegrityFingerprint: "fp",
    }
}

async function capture(run: (client: any) => Promise<void>): Promise<string> {
    const requests: any[] = []
    const client = { session: { prompt: async (request: any) => void requests.push(request) } }
    await run(client)
    assert.equal(requests.length, 1)
    return requests[0].body.parts.map((part: any) => part.text ?? "").join("\n")
}

describe("CP-ctx-051 lane E — truthful human surfaces", () => {
    it("stats separates active readable populations, cumulative tokens and excluded sessions", async () => {
        const raw = [message("removed", "assistant", 1, [{ id: "text", type: "text", text: "old" }]), message("body", "assistant", 2, [{ id: "part", type: "tool", callID: "call", tool: "read", state: { status: "completed", input: {}, output: "raw" } }])]
        const saved = createSessionState()
        saved.sessionId = "stats-readable"
        saved.stats.totalManageTokens = 123
        seedCurrentLegacyBlocks(saved, [], ["removed", "absent"])
        seedCurrentOutputRepresentation(saved, { callId: "call" })
        assert.equal(await saveSessionState(saved, logger, raw), true)
        const unavailable = createSessionState()
        unavailable.sessionId = "stats-unavailable"
        unavailable.stats.totalManageTokens = 9999
        assert.equal(await saveSessionState(unavailable, logger, []), true)
        let report = ""
        await handleStatsCommand({ state: createSessionState(), logger, sessionId: "stats-view", messages: [], client: { session: {
            messages: async ({ path }: any) => { if (path.id !== saved.sessionId) throw Error("raw unavailable"); return { data: raw } },
            prompt: async ({ body }: any) => { report = body.parts[0].text; return {} },
        } } })
        const aggregate = report.split("Saved sessions")[1]
        // SEMANTIC CHANGE, pinned deliberately rather than quietly re-baselined.
        //
        // The certified path excluded `stats-unavailable` because its raw messages could not be
        // read back from the host, and dropped its 9,999 durably-recorded tokens with it. The
        // counter path never consults raw, so that session still contributes what it actually
        // managed, and ONLY an unreadable or invalid sidecar is excluded. 123 + 9,999 = 10,122.
        //
        // This is the trade the all-time aggregate is allowed to make: per-session stays exact
        // (the session block above is computed from in-memory state), while the all-time total
        // sums durable counters. It also means this figure can EXCEED the certified path's,
        // because certification failure no longer removes a session from the sum.
        assert.match(aggregate, /Cumulative tokens managed: ~10\.1K tokens/)
        assert.match(aggregate, /Sessions included: 2/)
        assert.match(aggregate, /Sessions excluded: 0/)
        // The two replay-derived populations are no longer claimed for saved sessions.
        assert.doesNotMatch(aggregate, /Present messages omitted now:/)
    })
    it("context and stats count the certified current view, not the non-certifying classification view", async () => {
        const state = createSessionState()
        state.lastCompaction = 5
        state.outputAuthority.records = [exactRecord()]
        state.outputAuthority.nextCompressBlockId = 2
        state.outputAuthority.legacyCompressedMessageIds = ["native-old"]
        const messages = [
            message("native-old", "user", 1, [{ id: "old-part", type: "text", text: "old" }]),
            message("source", "user", 10, [{ id: "source-part", type: "text", text: "source" }]),
            message("commit", "assistant", 20, [
                {
                    id: "commit-part",
                    type: "tool",
                    callID: "call-compress",
                    tool: "compress",
                    state: { status: "completed", output: "ok" },
                },
            ]),
        ]

        const nonCertifying = deriveCurrentCompressionSnapshot(
            state,
            messages,
            "non-certifying",
        )
        assert.equal(nonCertifying.view.omittedMessageIds.has("source"), true)
        const breakdown = analyzeTokens(state, messages)
        assert.equal(
            breakdown.messagesOmittedNow,
            0,
            "certification suppresses the unrenderable exact record; absent and native IDs never count",
        )

        const context = await capture((client) =>
            handleContextCommand({
                client,
                state,
                config: deepCloneConfig(defaultConfig),
                logger,
                sessionId: "session",
                messages,
            }),
        )
        const stats = await capture((client) =>
            handleStatsCommand({ client, state, logger, sessionId: "session", messages }),
        )
        assert.match(context, /Messages omitted now: 0/)
        assert.match(stats, /Messages omitted now: 0/)
        assert.match(stats, /Saved sessions \(summed from durable counters, not replay-certified\):/)
        // The SESSION block still carries the certified active population — it is in memory here,
        // so it costs nothing. The all-time block no longer claims it.
        assert.match(stats, /Active managed tool outputs:/)
        assert.doesNotMatch(stats, /Present messages omitted now:/)
        assert.match(stats, /Cumulative tokens managed:/)
        // Wording follows the actual gate: nothing reads raw evidence on this path any more.
        assert.match(stats, /Sessions excluded:.*counter metadata unreadable or invalid/)
        assert.doesNotMatch(stats, /retained compression history|All-time:/)
    })

    it("stats names the selected numeric epoch and discloses a pending positive-credit reset", async () => {
        const state = createSessionState()
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch({
            providerId: "anthropic",
            modelId: "opus-alias",
            apiModelId: "claude-opus-5",
        })

        const text = await capture((client) =>
            handleStatsCommand({ client, state, logger, sessionId: "session", messages: [] }),
        )

        assert.match(text, /Numeric epoch:\s+legacy-unscoped/)
        assert.match(text, /Other-epoch sidecars omitted: 0/)
        assert.match(text, /Current ordinary epoch is pending the next positive-credit stats reset\./)
    })

    it("help states 3.x's undo consequence byte-exactly (CP-ctx-074 2.12, C-27)", async () => {
        const state = createSessionState()
        const text = await capture((client) =>
            handleHelpCommand({ client, state, logger, sessionId: "session", messages: [] }),
        )
        assert.match(
            text,
            /  \/undo removes management \(compress, prune, extract-distill, \/icm sweep\)\n  together with the message it is attached to; management attached to\n  messages you keep stays\. Edits that execute-management applies attach to\n  its tool call\. A sweep attaches to the newest stored message that is not\n  an unfinished reply or a user-only note; queued edits that overflow\n  protection applies attach to the newest such message the request had\n  loaded\. Undo through the attached message to remove them\./,
        )
    })

    // v1's own expectations (V tests/human-surfaces.test.ts:196-202); 3.x drains it again (fu1 F-17).
    it("the unrenderable warning distinguishes exact restoration from legacy residual", () => {
        const text = buildUnrenderableBlocksWarning([1, 4])
        assert.match(text, /b1, b4/)
        assert.match(text, /source messages return/)
        assert.match(text, /may keep source messages omitted without its summary/)
        assert.match(text, /Nothing is deleted/)
    })

    it("native forks carry or drop whole units, without a v1 reduced-carry/view-repair toast", async () => {
        // CP074 §2.13 retires v1 custody. Exercise the replacement guarantee in both directions;
        // this does not waive M3's separate degraded legacy-conversion loss reporting.
        await witnessNativeForkUnit(false)
        await witnessNativeForkUnit(true)
        const source = readFileSync(new URL("../lib/host/v2/lifecycle.ts", import.meta.url), "utf8")
        assert.doesNotMatch(source, /omitted-message history cannot be attributed across this fork boundary/)
        assert.doesNotMatch(source, /viewRepairMessageIds|stale compression state still hides/)
    })
})
