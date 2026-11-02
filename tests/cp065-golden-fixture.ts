/**
 * CP-ctx-065 readers stream — the shared fixture behind the golden-bytes and notices-column tests.
 *
 * One conversation, built the way the host stores it, with an optional SAMS-style `"context"`
 * admission notice before the first user message and an optional ICM `"event"` notice after the
 * first response. The golden test renders it WITHOUT any notice and without the column condition,
 * and pins the bytes the unmodified base produced (`f5a7bca`), so "byte-identical to today" is
 * checked against a recorded artifact rather than against a second run of the changed code.
 */
import {
    establishTestOrdinaryEpoch,
    recordAliasProvenance,
    TEST_REQUEST_OBSERVATION,
    createTestSessionState,
} from "./ordinary-epoch-fixture.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

export const GOLDEN_SES = "ses_cp065_golden"

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

const readPart = (callID: string, output: string, messageID: string): any => ({
    type: "tool",
    id: `p-${callID}`,
    callID,
    tool: "read",
    messageID,
    sessionID: GOLDEN_SES,
    state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
})

/**
 * A stored notice exactly as the host stores it (CP-ctx-065 §4.3, H1): a user-role record carrying
 * the `notice` marker and `agent`/`model` copied from the latest non-notice user message, with one
 * synthetic text part in the `<notice producer="…">` wrapper.
 */
export function storedNotice(
    id: string,
    created: number,
    kind: "event" | "context",
    text: string,
    producer = kind === "context" ? "sams" : "icm",
    fields: { agent: string; model: { providerID: string; modelID: string } } = PROMPT_FIELDS,
    sessionID = GOLDEN_SES,
): any {
    return {
        info: {
            id,
            sessionID,
            role: "user",
            time: { created },
            ...fields,
            notice: { producer, key: `${producer}-${id}`, kind },
        },
        parts: [
            {
                type: "text",
                id: `${id}_p`,
                messageID: id,
                sessionID,
                synthetic: true,
                text: `<notice producer="${producer}">\n${text}\n</notice>`,
            },
        ],
    }
}

export interface GoldenOptions {
    /** A `"context"` admission notice before the first user message. */
    readonly contextNotice?: boolean
    /** An `"event"` notice stored after the first response. */
    readonly eventNotice?: boolean
}

export function goldenConversation(options: GoldenOptions = {}): any[] {
    const messages: any[] = []
    if (options.contextNotice) {
        messages.push(storedNotice("n_ctx", 90, "context", "SESSION START STATE ".repeat(50)))
    }
    messages.push({
        info: {
            id: "u_first",
            sessionID: GOLDEN_SES,
            role: "user",
            time: { created: 100 },
            ...PROMPT_FIELDS,
        },
        parts: [
            {
                type: "text",
                text: "OPENING INSTRUCTION ".repeat(20),
                id: "u_first_p",
                messageID: "u_first",
                sessionID: GOLDEN_SES,
            },
        ],
    })
    messages.push({
        info: {
            id: "a1",
            sessionID: GOLDEN_SES,
            role: "assistant",
            time: { created: 200 },
            providerID: "anthropic",
            modelID: "claude-opus-5",
            tokens: { input: 40_000, output: 500, reasoning: 0, cache: { read: 0, write: 12_000 } },
        },
        parts: [
            {
                type: "text",
                text: "FIRST REPLY ".repeat(30),
                id: "a1_t",
                messageID: "a1",
                sessionID: GOLDEN_SES,
            },
            readPart("call_aread0aaaaaa", "AAAA ".repeat(200), "a1"),
            { type: "step-finish", id: "sf1", messageID: "a1", sessionID: GOLDEN_SES },
        ],
    })
    if (options.eventNotice) {
        messages.push(storedNotice("n_evt", 250, "event", "ICM PHASE LINE ".repeat(30)))
    }
    messages.push({
        info: {
            id: "a2",
            sessionID: GOLDEN_SES,
            role: "assistant",
            time: { created: 300 },
            providerID: "anthropic",
            modelID: "claude-opus-5",
            tokens: { input: 60_000, output: 700, reasoning: 0, cache: { read: 50_000, write: 0 } },
        },
        parts: [
            {
                type: "text",
                text: "SECOND REPLY ".repeat(30),
                id: "a2_t",
                messageID: "a2",
                sessionID: GOLDEN_SES,
            },
            readPart("call_bread0bbbbbb", "BBBB ".repeat(200), "a2"),
            { type: "step-finish", id: "sf2", messageID: "a2", sessionID: GOLDEN_SES },
        ],
    })
    messages.push({
        info: {
            id: "u_current",
            sessionID: GOLDEN_SES,
            role: "user",
            time: { created: 400 },
            ...PROMPT_FIELDS,
        },
        parts: [
            {
                type: "text",
                text: "THE LIVE INSTRUCTION ".repeat(20),
                id: "u_current_p",
                messageID: "u_current",
                sessionID: GOLDEN_SES,
            },
        ],
    })
    return messages
}

export function goldenState(): any {
    const state: any = createTestSessionState()
    state.sessionId = GOLDEN_SES
    establishTestOrdinaryEpoch(state)
    state.modelLimitsFor = TEST_REQUEST_OBSERVATION
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    for (const callID of ["call_aread0aaaaaa", "call_bread0bbbbbb"]) {
        state.toolParameters.set(callID, {
            tool: "read",
            parameters: { filePath: `${callID}.txt` },
            step: 0,
            tokenCount: 500,
        })
        state.toolIdList.push(callID)
    }
    return state
}

/** The adapter input, assembled the way `hooks.ts` assembles it; `presented` equals `raw` here. */
export function goldenAdapterInput(options: GoldenOptions = {}, overrides: any = {}): any {
    const raw = goldenConversation(options)
    const presented = goldenConversation(options)
    const state = overrides.state ?? goldenState()
    recordAliasProvenance(state, raw as any)
    assignMessageRefs(state, presented as any)
    const activeTable = buildManagementActiveView(
        state,
        presented as any,
        state.toolParameters.keys(),
    )
    return {
        state,
        presented,
        raw,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        enabled: { prune: true, distill: true },
        protectedTools: [],
        ...LEGACY_MANAGED_PROTECTION,
        countText: (t: string) => Math.ceil(t.length / 4),
        ...overrides,
    }
}

export function goldenConfig(): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.mode = "optimize"
    return config
}

/** Captures the one `/icm context` message `sendIgnoredMessage` sends. */
export async function captureIgnored(run: (client: any) => Promise<void>): Promise<string> {
    const requests: any[] = []
    const client = { session: { prompt: async (request: any) => void requests.push(request) } }
    await run(client)
    if (requests.length !== 1)
        throw new Error(`expected one ignored message, saw ${requests.length}`)
    return requests[0].body.parts.map((part: any) => part.text ?? "").join("\n")
}
