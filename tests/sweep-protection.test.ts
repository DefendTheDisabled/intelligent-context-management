import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { createSessionState } from "../lib/state/state.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { computeCandidateRecordIntegrity } from "../lib/state/fingerprints.js"
import {
    establishExactOwningCurrency,
    TEST_EXACT_READING,
} from "./ordinary-epoch-fixture.js"

const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
}

const tool = (
    callID: string,
    toolName = "read",
    input: any = { filePath: `src/${callID}.ts` },
    output = `output for ${callID} `.repeat(20),
): any => ({
    id: `prt_${callID}`,
    type: "tool",
    callID,
    tool: toolName,
    state: { status: "completed", input, output },
})

const message = (id: string, role: "user" | "assistant", created: number, parts: any[]): any => ({
    info: {
        id,
        role,
        time: { created },
        ...(role === "user"
            ? {
                  agent: "build",
                  model: { providerID: "anthropic", modelID: "claude" },
              }
            : {}),
    },
    parts,
})

const openingUser = (created = 1): any =>
    message("msg_user", "user", created, [{ id: "prt_user", type: "text", text: "go" }])

function makeConfig(mutate: (config: any) => void = () => {}): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.commands.protectedTools = []
    config.protectedFilePatterns = []
    config.protectedUserMessages = false
    mutate(config)
    return config
}

function makeState(suffix: string): any {
    const state: any = createSessionState()
    state.sessionId = `ses_sweep_${suffix}`
    state.currentStep = 10
    return state
}

function captureClient(raw: any[]): { client: any; messages: string[] } {
    const messages: string[] = []
    return {
        messages,
        client: {
            session: {
                messages: async () => ({ data: raw }),
                prompt: async ({ body }: any) => {
                    messages.push(body.parts[0].text)
                    return {}
                },
            },
        },
    }
}

async function sweep(input: {
    state: any
    config: any
    messages: any[]
    args?: string[]
}): Promise<string> {
    // Owning-currency story (b), EXACT. These tests vary sweep protection, not provider
    // provenance, so make the actual last assistant a genuine accepted reading/owner through
    // the shared CP-ctx-053 fixture path before invoking the production command.
    const owner = [...input.messages].reverse().find((entry) => entry.info.role === "assistant")
    if (owner) {
        owner.info.providerID = TEST_EXACT_READING.providerId
        owner.info.modelID = TEST_EXACT_READING.modelId
        owner.info.tokens ??= {
            input: 99,
            output: 1,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        }
        await establishExactOwningCurrency(input.state, [owner.info.id], TEST_EXACT_READING)
    }
    const captured = captureClient(input.messages)
    await handleSweepCommand({
        client: captured.client,
        state: input.state,
        config: input.config,
        logger,
        sessionId: input.state.sessionId,
        messages: input.messages,
        args: input.args ?? ["100"],
        workingDirectory: "C:/repo",
    })
    assert.equal(captured.messages.length, 1)
    return captured.messages[0]
}

class SelectiveDropMap<K, V> extends Map<K, V> {
    readonly dropped = new Set<K>()

    override set(key: K, value: V): this {
        if (!this.dropped.has(key)) super.set(key, value)
        return this
    }
}

function exactOmissionRecord(): any {
    return {
        kind: "exact-compress",
        authoredKey: {
            messageOrdinal: 1,
            messageCreatedAt: 3,
            messageId: "msg_commit",
            partIndex: 0,
            partId: "prt_call_commit",
            callId: "call_commit",
        },
        selectedSourceMessageIds: ["msg_omitted"],
        removableMessageIds: [],
        omittedMessageIds: ["msg_omitted"],
        retainedMessageIds: [],
        marginallyNewlyOmittedMessageIds: [],
        outputEffects: [],
        createdBlockId: 1,
        anchorMessageId: "msg_commit",
        storedSummary: "summary",
        consumedBlocks: [],
        preserveEvidence: [],
        commit: {
            kind: "tool-call",
            messageId: "msg_commit",
            partId: "prt_call_commit",
            callId: "call_commit",
        },
        originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
        forkLineage: [],
        recordIntegrityFingerprint: "fp",
    }
}

describe("CP-ctx-054 L5 sweep protection", () => {
    it("separates known inoperable forms from missing protection metadata", async () => {
        const state = makeState("inoperable")
        const cache = new SelectiveDropMap<string, any>()
        for (const id of ["withheld", "pending", "unknown"]) cache.dropped.add(id)
        state.toolParameters = cache
        state.overflowWithheldCallIds.add("withheld")
        const pending = tool("pending")
        pending.state.status = "running"
        const report = await sweep({ state, config: makeConfig((config) => { config.commands.protectedTools = ["write"] }), messages: [
            openingUser(), message("bodies", "assistant", 2, [tool("withheld"), pending, tool("unknown"), tool("ordinary")]),
        ] })
        assert.match(report, /\(skipped: 2 inoperable, 1 unknown \(recent or uncached\)\)/)
        assert.match(report, /Inoperable outputs have no manageable body or are not terminal; sweep leaves them unchanged\./)
        assert.deepEqual(Object.keys(state.outputAuthority.outputs.revisions), ["ordinary"])
        assert.doesNotMatch(report, /promote/)
    })
    it("warms a cold cache with the current journal omission view before collecting candidates", async () => {
        const state = makeState("omission")
        const record = exactOmissionRecord()
        record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
        state.outputAuthority.records = [record]
        state.outputAuthority.nextCompressBlockId = 2
        const messages = [
            message("msg_omitted", "assistant", 2, [tool("call_omitted")]),
            message("msg_commit", "assistant", 3, [tool("call_commit", "compress")]),
            openingUser(4),
        ]

        await sweep({ state, config: makeConfig(), messages, args: [] })

        assert.equal(state.toolParameters.has("call_omitted"), false)
        assert.equal(state.toolParameters.has("call_commit"), true)
        assert.equal(state.outputAuthority.outputs.revisions.call_omitted, undefined)
    })

    it("protects the same command tool with a warm or cold initial cache", async () => {
        const run = async (warm: boolean): Promise<{ managed: boolean; report: string }> => {
            const state = makeState(warm ? "warm" : "cold")
            if (warm) {
                state.toolParameters.set("call_write", {
                    tool: "write",
                    parameters: { filePath: "src/a.ts" },
                    status: "completed",
                    step: 0,
                })
            }
            const report = await sweep({
                state,
                config: makeConfig((config) => {
                    config.commands.protectedTools = ["write"]
                }),
                messages: [
                    openingUser(),
                    message("msg_tools", "assistant", 2, [tool("call_write", "write")]),
                ],
            })
            return { managed: state.outputAuthority.outputs.revisions.call_write?.revisions.at(-1)?.representation.kind === "prune", report }
        }

        const cold = await run(false)
        const warm = await run(true)
        assert.deepEqual(cold, warm)
        assert.equal(cold.managed, false)
        assert.match(cold.report, /\(skipped: 1 protected tool\(s\)\)/)
    })

    it("classifies each candidate once and renders every skip category in exact order", async () => {
        const state = makeState("categories")
        seedCurrentOutputRepresentation(state, { callId: "call_managed" })
        const cache = new SelectiveDropMap<string, any>()
        cache.dropped.add("call_unknown")
        state.toolParameters = cache

        const report = await sweep({
            state,
            config: makeConfig((config) => {
                config.commands.protectedTools = ["write"]
                config.protectedFilePatterns = ["**/secret.txt"]
                config.protectedUserMessages = true
            }),
            messages: [
                openingUser(),
                message("msg_managed", "assistant", 2, [tool("call_managed")]),
                message("msg_protected_tool", "user", 3, [
                    tool("call_protected_tool", "write", { filePath: "src/secret.txt" }),
                ]),
                message("msg_protected_file", "assistant", 4, [
                    tool("call_protected_file", "read", { filePath: "src/secret.txt" }),
                ]),
                message("msg_icm_summary_user_tool", "user", 5, [tool("call_user")]),
                message("msg_unknown", "assistant", 6, [tool("call_unknown")]),
                message("msg_swept", "assistant", 7, [tool("call_swept")]),
            ],
        })

        assert.deepEqual(Object.keys(state.outputAuthority.outputs.revisions).sort(), ["call_managed", "call_swept"])
        const exactSkip =
            "(skipped: 1 already managed, 1 protected tool(s), 1 protected file path(s), 1 in user message(s), 1 unknown (recent or uncached))"
        const exactExplanation =
            "Unknown outputs are skipped rather than swept: their metadata is not cached yet (within step protection) or was evicted, so their protection could not be checked."
        assert.ok(report.includes(exactSkip))
        assert.ok(report.includes(exactExplanation))
        assert.ok(report.indexOf(exactSkip) < report.indexOf(exactExplanation))
    })

    it("fails a metadata-unknown output closed only while a metadata-dependent predicate is active", async () => {
        const run = async (
            suffix: string,
            mutate: (config: any) => void,
        ): Promise<{ managed: boolean; report: string }> => {
            const state = makeState(suffix)
            const cache = new SelectiveDropMap<string, any>()
            cache.dropped.add("call_unknown")
            state.toolParameters = cache
            const report = await sweep({
                state,
                config: makeConfig(mutate),
                messages: [
                    openingUser(),
                    message("msg_unknown", "assistant", 2, [tool("call_unknown")]),
                ],
            })
            return { managed: state.outputAuthority.outputs.revisions.call_unknown?.revisions.at(-1)?.representation.kind === "prune", report }
        }

        for (const predicate of [
            (config: any) => (config.commands.protectedTools = ["write"]),
            (config: any) => (config.protectedFilePatterns = ["**/secret.txt"]),
        ]) {
            const needed = await run("unknown_needed", predicate)
            assert.equal(needed.managed, false)
            assert.match(needed.report, /1 unknown \(recent or uncached\)/)
        }

        const irrelevant = await run("unknown_irrelevant", () => {})
        assert.equal(irrelevant.managed, true)
        assert.doesNotMatch(irrelevant.report, /unknown \(recent or uncached\)/)
        assert.match(irrelevant.report, /tool with unknown metadata/)
        assert.match(irrelevant.report, /Tokens managed: ~[1-9][0-9]*/)
    })

    it("uses the governing step key and reset lift through cache admission", async () => {
        const run = async (input: {
            awarenessEnabled: boolean
            resetActive: boolean
            suffix: string
        }): Promise<{ managed: boolean; report: string }> => {
            const state = makeState(input.suffix)
            state.currentStep = 1
            state.resetActive = input.resetActive
            const config = makeConfig((value) => {
                value.commands.protectedTools = []
                value.contextAwareness.enabled = input.awarenessEnabled
                value.contextAwareness.stepProtection = input.awarenessEnabled ? 1 : 0
                value.stepProtection.enabled = !input.awarenessEnabled
                value.stepProtection.steps = 1
            })
            const report = await sweep({
                state,
                config,
                messages: [
                    openingUser(),
                    message("msg_recent", "assistant", 2, [
                        { id: "prt_step", type: "step-start" },
                        tool("call_recent"),
                    ]),
                ],
            })
            return { managed: state.outputAuthority.outputs.revisions.call_recent?.revisions.at(-1)?.representation.kind === "prune", report }
        }

        for (const awarenessEnabled of [true, false]) {
            const held = await run({
                awarenessEnabled,
                resetActive: false,
                suffix: `step_${awarenessEnabled}`,
            })
            assert.equal(held.managed, false)
            assert.match(held.report, /1 unknown \(recent or uncached\)/)

            const reset = await run({
                awarenessEnabled,
                resetActive: true,
                suffix: `reset_${awarenessEnabled}`,
            })
            assert.equal(reset.managed, true)
        }
    })

    it("does not fail closed on absent input when file-path protection is inactive", async () => {
        const state = makeState("no_file_predicate")
        const noInput = tool("call_no_input")
        delete noInput.state.input

        await sweep({
            state,
            config: makeConfig(),
            messages: [openingUser(), message("msg_no_input", "assistant", 2, [noInput])],
        })

        assert.equal(state.outputAuthority.outputs.revisions.call_no_input.revisions.at(-1).representation.kind, "prune")
    })

    it("keeps async callback regions outside sweep's tool-part-only target class", async () => {
        const state = makeState("callback")
        const callbackBody = "async task callback body"
        const messages = [
            openingUser(),
            message("msg_source", "assistant", 2, [tool("call_task", "task")]),
            message("msg_callback", "user", 3, [
                {
                    id: "prt_callback",
                    type: "text",
                    text: callbackBody,
                    synthetic: true,
                    metadata: { task_call_id: "call_task" },
                },
            ]),
        ]

        await sweep({
            state,
            config: makeConfig((config) => {
                config.commands.protectedTools = ["task"]
            }),
            messages,
        })

        assert.deepEqual(state.manage.regionRevisions, {})
        assert.equal(messages[2].parts[0].text, callbackBody)
    })
})
