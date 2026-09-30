import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { handleContextCommand } from "../lib/commands/context.js"
import { createChatMessageTransformHandler } from "../lib/hooks.js"
import { remapCurrentForkedState } from "../lib/fork.js"
import { createSessionState, resetSessionState } from "../lib/state/state.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"

function config(): any {
    const value: any = deepCloneConfig(defaultConfig)
    value.compactionAuto = false
    value.manageNotification = "off"
    value.snapshots = "off"
    return value
}

let sequence = 0
function transcript(sessionID: string): any[] {
    const suffix = String(++sequence).padStart(4, "0")
    return [
        {
            info: {
                id: `msg_user_${suffix}`,
                role: "user",
                sessionID,
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-opus-5" },
                time: { created: 1_756_000_000_000 + sequence },
            },
            parts: [{ id: `prt_user_${suffix}`, type: "text", text: "inspect context" }],
        },
    ]
}

const noopLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    async saveContext() {},
    forSession() {
        return this
    },
}

async function renderContext(value: any): Promise<string> {
    const sessionID = `ses_context_${String(++sequence).padStart(4, "0")}`
    const state: any = createSessionState()
    state.sessionId = sessionID
    const messages = transcript(sessionID)
    let rendered = ""
    const client = {
        session: {
            prompt: async (request: any) => {
                rendered = request.body.parts.map((part: any) => part.text ?? "").join("\n")
                return {}
            },
        },
    }

    await handleContextCommand({
        client,
        state,
        config: value,
        logger: noopLogger,
        sessionId: sessionID,
        messages,
    } as any)

    assert.notEqual(rendered, "", "the production command must emit one report")
    return rendered
}

function protectionBlock(report: string): string {
    const marker = "Protection (effective):"
    const start = report.indexOf(marker)
    assert.ok(start >= 0, `missing ${marker} block:\n${report}`)
    return report.slice(start).trimEnd()
}

describe("CP-ctx-054 L7b /icm context protection disclosure", () => {
    it("renders the package-default relations and governing context-awareness step key exactly", async () => {
        const value = config()
        value.protectedFilePatterns = ["**/project-state.md", "**/AGENTS.md"]

        assert.equal(
            protectionBlock(await renderContext(value)),
            // CP-ctx-067 Part A — the package defaults protect only user messages: the three
            // tool-name lists are empty and the two managed-content relations are off. Both new
            // keys are disclosed beside `protectedUserMessages`.
            [
                "Protection (effective):",
                "  extract-distill / prune:   (none)   (tools.settings.protectedTools)",
                "  compress anchors:          (none)   (tools.compress.protectedTools)",
                "  /icm sweep:                (none)   (commands.protectedTools)",
                "  user-authored messages:    protected   (protectedUserMessages: true)",
                "  compressed blocks:         not protected   (protectedCompressedBlocks: false)",
                "  distilled outputs:         not protected   (protectedDistilledOutputs: false)",
                "  file patterns:             2 — **/project-state.md, **/AGENTS.md   (protectedFilePatterns)",
                "  step hold:                 4 steps   (contextAwareness.stepProtection governs; top-level stepProtection is ignored while contextAwareness.enabled is true)",
                "  promotion:                 enabled   (contextAwareness.promotion.enabled)",
            ].join("\n"),
        )
    })

    it("renders Task-off relation polarity, empty lists, disabled user protection, and promotion", async () => {
        const value = config()
        const six = ["write", "edit", "multiedit", "apply_patch", "skill", "question"]
        value.tools.settings.protectedTools = six
        value.tools.compress.protectedTools = []
        value.commands.protectedTools = six
        value.protectedUserMessages = false
        value.protectedFilePatterns = []
        value.contextAwareness.stepProtection = 0
        value.contextAwareness.promotion.enabled = false

        const block = protectionBlock(await renderContext(value))
        assert.match(
            block,
            /extract-distill \/ prune:   write, edit, multiedit, apply_patch, skill, question/,
        )
        assert.match(block, /compress anchors:          \(none\)/)
        assert.match(
            block,
            /\/icm sweep:                write, edit, multiedit, apply_patch, skill, question/,
        )
        assert.match(
            block,
            /user-authored messages:    not protected   \(protectedUserMessages: false\)/,
        )
        assert.match(block, /file patterns:             0 — \(none\)   \(protectedFilePatterns\)/)
        assert.match(
            block,
            /step hold:                 off   \(contextAwareness\.stepProtection: 0\)/,
        )
        assert.match(
            block,
            /promotion:                 disabled   \(contextAwareness\.promotion\.enabled\)/,
        )
        for (const relationLine of block.split("\n").slice(1, 4)) {
            assert.doesNotMatch(
                relationLine,
                /\btask\b/,
                "Task must be absent from all three lists",
            )
        }
    })

    it("names the top-level step key only when context awareness is disabled", async () => {
        const enabled = config()
        enabled.contextAwareness.enabled = false
        enabled.stepProtection.enabled = true
        enabled.stepProtection.steps = 7
        assert.match(
            protectionBlock(await renderContext(enabled)),
            /step hold:                 7 steps   \(top-level stepProtection governs; contextAwareness is disabled\)/,
        )

        const disabled = config()
        disabled.contextAwareness.enabled = false
        disabled.stepProtection.enabled = false
        assert.match(
            protectionBlock(await renderContext(disabled)),
            /step hold:                 off   \(top-level stepProtection\.enabled: false\)/,
        )
    })
})

function captureLogger(): any {
    const entries: Array<{ sessionID: string; message: string; details: any }> = []
    const base: any = {
        entries,
        forSession(sessionID: string) {
            return {
                debug(message: string, details?: any) {
                    entries.push({ sessionID, message, details })
                },
                info(message: string, details?: any) {
                    entries.push({ sessionID, message, details })
                },
                warn(message: string, details?: any) {
                    entries.push({ sessionID, message, details })
                },
                error(message: string, details?: any) {
                    entries.push({ sessionID, message, details })
                },
                async saveContext() {},
            }
        },
    }
    return base
}

function protectionEntries(logger: any, sessionID?: string): any[] {
    return logger.entries.filter(
        (entry: any) =>
            entry.message === "Protection (effective)" &&
            (sessionID === undefined || entry.sessionID === sessionID),
    )
}

describe("CP-ctx-054 L7b effective-protection enrollment log", () => {
    it("logs the exact effective relations once per live session and gives a second session its own record", async () => {
        const value = config()
        value.tools.settings.protectedTools = ["read"]
        value.tools.compress.protectedTools = []
        value.commands.protectedTools = ["write"]
        value.protectedUserMessages = false
        // CP-ctx-067 Part A — one key on and one off, so the record cannot pass by echoing a
        // shared value into both fields.
        value.protectedCompressedBlocks = true
        value.protectedDistilledOutputs = false
        value.protectedFilePatterns = ["**/*.pem", "**/.env"]
        value.contextAwareness.stepProtection = 5
        value.contextAwareness.promotion.enabled = false

        const first: any = createSessionState()
        first.sessionId = "ses_log_first"
        const second: any = createSessionState()
        second.sessionId = "ses_log_second"
        const sessions = new Map<string, any>([
            [first.sessionId, first],
            [second.sessionId, second],
        ])
        const logger = captureLogger()
        const handler = createChatMessageTransformHandler({}, sessions, logger, value)

        await handler({}, { messages: transcript(first.sessionId) })
        await handler({}, { messages: transcript(first.sessionId) })
        await handler({}, { messages: transcript(second.sessionId) })

        assert.equal(protectionEntries(logger, first.sessionId).length, 1)
        assert.equal(protectionEntries(logger, second.sessionId).length, 1)
        assert.deepEqual(protectionEntries(logger, first.sessionId)[0]?.details, {
            settingsProtectedTools: "read",
            compressProtectedTools: "",
            commandsProtectedTools: "write",
            protectedUserMessages: false,
            protectedCompressedBlocks: true,
            protectedDistilledOutputs: false,
            filePatterns: 2,
            stepHold: "5 (contextAwareness.stepProtection)",
            promotionEnabled: false,
        })
        assert.equal(first.protectionConfigLogged, true)
        assert.equal(second.protectionConfigLogged, true)
    })

    it("uses the top-level step source in the record when context awareness is disabled", async () => {
        const value = config()
        value.contextAwareness.enabled = false
        value.stepProtection.enabled = true
        value.stepProtection.steps = 9
        const state: any = createSessionState()
        state.sessionId = "ses_log_top_level"
        const logger = captureLogger()
        const handler = createChatMessageTransformHandler(
            {},
            new Map([[state.sessionId, state]]),
            logger,
            value,
        )

        await handler({}, { messages: transcript(state.sessionId) })
        assert.equal(
            protectionEntries(logger, state.sessionId)[0]?.details.stepHold,
            "9 (stepProtection, top-level)",
        )
    })

    it("keeps the latch process-local: whole-state reset and a cold same-session state both re-log", async () => {
        const value = config()
        const sessionID = "ses_log_restart"
        const live: any = createSessionState()
        live.sessionId = sessionID
        assert.equal(live.protectionConfigLogged, false)
        const logger = captureLogger()
        const sessions = new Map([[sessionID, live]])
        const handler = createChatMessageTransformHandler({}, sessions, logger, value)

        await handler({}, { messages: transcript(sessionID) })
        assert.equal(protectionEntries(logger, sessionID).length, 1)

        resetSessionState(live)
        live.sessionId = sessionID
        assert.equal(live.protectionConfigLogged, false)
        await handler({}, { messages: transcript(sessionID) })
        assert.equal(protectionEntries(logger, sessionID).length, 2)

        const cold: any = createSessionState()
        cold.sessionId = sessionID
        sessions.set(sessionID, cold)
        await handler({}, { messages: transcript(sessionID) })
        assert.equal(protectionEntries(logger, sessionID).length, 3)
    })

    it("never writes or fork-remaps the process-local latch", () => {
        const live: any = createSessionState()
        live.protectionConfigLogged = true
        const persisted: any = snapshotPersistedSessionState(live)
        assert.equal("protectionConfigLogged" in persisted, false)
        assert.doesNotMatch(JSON.stringify(persisted), /protectionConfigLogged/)

        const forked = remapCurrentForkedState(
            persisted,
            [],
            {
                sourceSessionID: "source",
                targetSessionID: "target",
                messageIDMap: {},
                partIDMap: {},
                copiedCallIDs: [],
            },
            [],
        )
        assert.equal("protectionConfigLogged" in forked, false)
        assert.equal(createSessionState().protectionConfigLogged, false)
    })
})
