import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createSessionState } from "../lib/state/state.js"
import { deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { analyzeTokens, handleContextCommand } from "../lib/commands/context.js"
import { handleStatsCommand } from "../lib/commands/stats.js"
import { handleHelpCommand } from "../lib/commands/help.js"
import { buildUnrenderableBlocksWarning } from "../lib/state/compress-journal.js"
import { buildOrdinaryCounterEpoch } from "../lib/state/ordinary-counter-epoch.js"

const logger: any = { debug() {}, info() {}, warn() {}, error() {} }

function message(id: string, role: "user" | "assistant", created: number, parts: any[]): any {
    return {
        info: {
            id,
            role,
            time: { created },
            ...(role === "user"
                ? { agent: "build", model: { providerID: "test", modelID: "test" } }
                : { tokens: { input: 500, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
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
        inducedOutputIds: [],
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
    it("context and stats count the certified current view, not the non-certifying classification view", async () => {
        const state = createSessionState()
        state.lastCompaction = 5
        state.compressJournal = [exactRecord()]
        state.legacyCompressedMessageIds = ["native-old"]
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
            handleContextCommand({ client, state, logger, sessionId: "session", messages }),
        )
        const stats = await capture((client) =>
            handleStatsCommand({ client, state, logger, sessionId: "session", messages }),
        )
        assert.match(context, /Messages omitted now: 0/)
        assert.match(stats, /Messages omitted now: 0/)
        assert.match(stats, /Distinct messages represented in retained compression history:/)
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

    it("help states the grade-accurate undo consequence byte-exactly", async () => {
        const state = createSessionState()
        const text = await capture((client) =>
            handleHelpCommand({ client, state, logger, sessionId: "session", messages: [] }),
        )
        assert.match(
            text,
            /After your next message, \/undo can restore journal-backed output revisions\.\n  For an ordinary compression created while this updated ICM is running, \/undo\n  removes its summary and returns source messages as OpenCode still holds them\.\n  A compression carried from older ICM state, or created on the degraded\n  no-commit path, may keep source messages omitted\. Full compaction retires\n  undo history\./,
        )
    })

    it("the unrenderable warning distinguishes exact restoration from legacy residual", () => {
        const text = buildUnrenderableBlocksWarning([1, 4])
        assert.match(text, /b1, b4/)
        assert.match(text, /source messages return/)
        assert.match(text, /may keep source messages omitted without its summary/)
        assert.match(text, /Nothing is deleted/)
    })

    it("retains Rule-S reduced-carry disclosure and has no obsolete view-repair toast", () => {
        const source = readFileSync(new URL("../lib/fork.ts", import.meta.url), "utf8")
        assert.match(source, /omitted-message history cannot be attributed across this fork boundary/)
        assert.doesNotMatch(source, /viewRepairMessageIds|stale compression state still hides/)
    })
})
