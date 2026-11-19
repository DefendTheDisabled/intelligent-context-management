import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCompressTool } from "./kernel-tool-context.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { stepChronology } from "../lib/state/utils.js"
import { syncToolCache, trimToolParametersCache } from "../lib/state/tool-cache.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { assignMessageRefs } from "./message-refs-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const TASK_FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const PARENT = "ses_cp054_compress_holds"
const CHILD: string = TASK_FIXTURE.childSessionId

const taskBytes = (name: string): string => {
    const found = TASK_FIXTURE.cases.find((entry: any) => entry.name === name)
    assert.ok(found, `missing Task-return fixture ${name}`)
    return found.text
}

const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return logger
    },
}

let sequence = 0
const nextPartId = (): string => `prt_hold_${String(++sequence).padStart(20, "0")}`

const user = (id: string, created: number, text: string): any => ({
    info: {
        id,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created },
    },
    parts: [{ id: nextPartId(), type: "text", text }],
})

const assistant = (id: string, created: number, parts: any[]): any => ({
    info: { id, role: "assistant", sessionID: PARENT, time: { created } },
    parts,
})

const text = (value: string): any => ({ id: nextPartId(), type: "text", text: value })
const step = (): any => ({ id: nextPartId(), type: "step-start" })
const toolPart = (
    callID: string,
    tool = "read",
    input: any = { filePath: `src/${callID}.ts` },
): any => ({
    id: nextPartId(),
    type: "tool",
    callID,
    tool,
    state: {
        status: "completed",
        input,
        output: `raw output for ${callID} `.repeat(40),
    },
})

function taskEpisode(
    created = 10,
    status = "completed",
): { source: any; callback: any; callID: string } {
    const callID = `call_task_${++sequence}`
    const source = assistant(`msg_task_source_${sequence}`, created, [
        step(),
        {
            id: nextPartId(),
            type: "tool",
            tool: "task",
            callID,
            state: {
                status,
                input: { description: "run analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: PARENT,
                },
                output: taskBytes("running.started"),
            },
        },
    ])
    const callback = {
        info: {
            id: `msg_callback_${sequence}`,
            role: "user",
            sessionID: PARENT,
            agent: "build",
            model: { providerID: "anthropic", modelID: "claude-opus-5" },
            time: { created: created + 1 },
        },
        parts: [
            {
                id: nextPartId(),
                type: "text",
                synthetic: true,
                text: taskBytes("completed.plain"),
            },
        ],
    }
    return { source, callback, callID }
}

function configFor(
    input: {
        steps?: number
        patterns?: string[]
        awarenessEnabled?: boolean
    } = {},
): any {
    const config: any = deepCloneConfig(defaultConfig)
    const steps = input.steps ?? 0
    config.manageNotification = "off"
    config.protectedUserMessages = false
    config.protectedFilePatterns = input.patterns ?? []
    config.tools.compress.protectedTools = []
    config.contextAwareness.enabled = input.awarenessEnabled ?? true
    config.contextAwareness.stepProtection = steps
    config.stepProtection.enabled = steps > 0
    config.stepProtection.steps = steps
    return config
}

function stateFor(messages: any[]): any {
    const state: any = createSessionState()
    state.sessionId = PARENT
    state.contextAwareness.managementPhaseActive = true
    assignMessageRefs(state, messages)
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    return state
}

const ref = (index: number): string => `msg${String(index).padStart(4, "0")}`

interface CompressOptions {
    preserve?: string[]
    startRef?: string
    endRef?: string
}

async function executeCompress(
    messages: any[],
    state: any,
    config: any,
    startIndex: number,
    endIndex: number,
    options: CompressOptions = {},
): Promise<string> {
    const client: any = {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
    const compressTool = createCompressTool({
        client,
        config,
        workingDirectory: "C:/repo",
        logger,
        getState: () => state,
    } as any) as any
    return compressTool.execute(
        {
            topic: "Held Range",
            content: {
                startId: options.startRef ?? ref(startIndex),
                endId: options.endRef ?? ref(endIndex),
                summary: "A faithful consolidated summary with the held content left outside.",
            },
            ...(options.preserve ? { preserve: options.preserve } : {}),
        },
        { sessionID: PARENT, messageID: "", ask: async () => {} },
    )
}

async function compress(
    messages: any[],
    state: any,
    config: any,
    startIndex: number,
    endIndex: number,
    options: CompressOptions = {},
): Promise<{ op: any; result: string }> {
    const result = await executeCompress(messages, state, config, startIndex, endIndex, options)
    const op = state.stagedOps.find((candidate: any) => candidate.tool === "compress")
    assert.ok(op, `compress did not stage: ${result}`)
    return { op, result }
}

const EMPTY_COMPRESS_RESULT =
    "Nothing to compress in range — every message and tool output is retained by compress protection, user-message protection, a file-pattern or step hold, or `preserve`. This call staged nothing and did not change your queue. Choose a range containing at least one eligible message or tool output."

async function assertEmptyCompress(
    messages: any[],
    state: any,
    config: any,
    startIndex: number,
    endIndex: number,
    options: CompressOptions = {},
): Promise<void> {
    const before = state.stagedOps.length
    await assert.rejects(
        () => executeCompress(messages, state, config, startIndex, endIndex, options),
        (error: any) => {
            assert.equal(error?.message, EMPTY_COMPRESS_RESULT)
            return true
        },
    )
    assert.equal(state.stagedOps.length, before, "an empty-removal refusal must not stage")
}

/**
 * CP-ctx-066 P6(c) — §3.11's PROPOSED text, written out rather than spliced from the constant
 * above, so the test does not share the implementation's construction. The refusal names the
 * first message in the range that a step hold with a KNOWN delivery step retains.
 */
const namedStepHoldResult = (heldRef: string): string =>
    "Nothing to compress in range — every message and tool output is retained by compress protection, user-message protection, a file-pattern or step hold, or `preserve`. From `" +
    heldRef +
    "` on, this range holds outputs delivered too recently to manage; step protection clears on its own, and promotion does not lift it. This call staged nothing and did not change your queue. Choose a range containing at least one eligible message or tool output."

async function assertNamedStepHold(
    messages: any[],
    state: any,
    config: any,
    startIndex: number,
    endIndex: number,
    heldRef: string,
): Promise<void> {
    const before = state.stagedOps.length
    await assert.rejects(
        () => executeCompress(messages, state, config, startIndex, endIndex),
        (error: any) => {
            assert.equal(error?.message, namedStepHoldResult(heldRef))
            return true
        },
    )
    assert.equal(state.stagedOps.length, before, "an empty-removal refusal must not stage")
}

describe("CP-ctx-054 L6 shared absolute chronology", () => {
    it("single-homes tool-cache's same-message step-start counter in stepChronology", () => {
        const inMessage = toolPart("call_same_message")
        const messages = [
            assistant("msg_same", 1, [step(), inMessage]),
            assistant("msg_age", 2, [step()]),
        ]
        const state = stateFor(messages)
        const chronology = stepChronology(state, messages, new Set<string>(), {
            includeToolParts: true,
        })
        assert.equal(chronology.total, 2)
        assert.equal(chronology.toolStepAtPart.get(inMessage), 1)

        syncToolCache(state, configFor({ steps: 1 }), logger, messages, new Set<string>())
        assert.equal(state.toolParameters.get("call_same_message")?.step, 1)
    })

    it("preserves the session current-step clock when a fresh tool-time fetch is one step ahead", () => {
        const atBoundary = toolPart("call_tool_time_boundary")
        const messages = [
            assistant("msg_prior_step", 1, [step(), atBoundary]),
            assistant("msg_invoking_step", 2, [step()]),
        ]
        const state = stateFor(messages)
        assert.equal(stepChronology(state, messages, new Set<string>()).total, 2)
        state.currentStep = 1

        syncToolCache(state, configFor({ steps: 1 }), logger, messages, new Set<string>())
        assert.equal(
            state.toolParameters.has("call_tool_time_boundary"),
            false,
            "tool-time raw total must not release a hold before sibling consumers",
        )
    })

    it("gives one occurrence the same age in whole-session and partial ranges", async () => {
        const target = toolPart("call_absolute")
        const messages = [
            user("msg_open", 1, "earlier instruction"),
            assistant("msg_pre_step", 2, [step()]),
            assistant("msg_target", 3, [target]),
            assistant("msg_free", 4, [text("free reply")]),
            assistant("msg_age_1", 5, [step()]),
            assistant("msg_age_2", 6, [step()]),
            user("msg_current", 7, "current instruction"),
        ]

        const wholeState = stateFor(messages)
        const whole = await compress(messages, wholeState, configFor({ steps: 2 }), 0, 5)
        const partialState = stateFor(messages)
        const partial = await compress(messages, partialState, configFor({ steps: 2 }), 2, 3)

        assert.equal(whole.op.manageableMessageIds.includes("msg_target"), true)
        assert.equal(partial.op.manageableMessageIds.includes("msg_target"), true)
        assert.equal(whole.op.manageableToolIds.includes("call_absolute"), true)
        assert.equal(partial.op.manageableToolIds.includes("call_absolute"), true)
    })

    it("uses the shared session clock when tool-time raw history includes the invoking step", async () => {
        const target = toolPart("call_compress_clock")
        const messages = [
            user("msg_open_clock", 1, "earlier instruction"),
            assistant("msg_clock_target", 2, [step(), target]),
            assistant("msg_clock_free", 3, [text("free message in range")]),
            assistant("msg_clock_invoking", 4, [step()]),
            user("msg_current_clock", 5, "current instruction"),
        ]
        const state = stateFor(messages)
        assert.equal(stepChronology(state, messages, new Set<string>()).total, 2)
        state.currentStep = 1

        const { op } = await compress(messages, state, configFor({ steps: 1 }), 1, 2)
        assert.equal(op.manageableMessageIds.includes("msg_clock_target"), false)
        assert.equal(op.manageableToolIds.includes("call_compress_clock"), false)
        assert.equal(op.manageableMessageIds.includes("msg_clock_free"), true)
    })

    it("uses mid-message [step-start, tool] age rather than message-granular age", async () => {
        const target = toolPart("call_mid_message")
        const messages = [
            user("msg_open_mid", 1, "earlier instruction"),
            assistant("msg_mid_target", 2, [step(), target]),
            assistant("msg_mid_age", 3, [step(), text("free after target")]),
            user("msg_current_mid", 4, "current instruction"),
        ]
        const state = stateFor(messages)
        const { op } = await compress(messages, state, configFor({ steps: 2 }), 1, 2)

        assert.equal(op.manageableMessageIds.includes("msg_mid_target"), false)
        assert.equal(op.manageableToolIds.includes("call_mid_message"), false)
        assert.equal(op.manageableMessageIds.includes("msg_mid_age"), true)
    })

    it("holds just-inside sync age, releases the exact boundary, and folds around it", async () => {
        const messages = [
            user("msg_open_boundary", 1, "earlier instruction"),
            assistant("msg_exact_boundary", 2, [step(), toolPart("call_exact_boundary")]),
            assistant("msg_inside", 3, [step(), toolPart("call_inside")]),
            assistant("msg_after", 4, [step(), text("free message after held output")]),
            user("msg_current_boundary", 5, "current instruction"),
        ]
        const state = stateFor(messages)
        const { op } = await compress(messages, state, configFor({ steps: 2 }), 1, 3)

        assert.equal(op.manageableMessageIds.includes("msg_exact_boundary"), true)
        assert.equal(op.manageableToolIds.includes("call_exact_boundary"), true)
        assert.equal(op.manageableMessageIds.includes("msg_inside"), false)
        assert.equal(op.manageableToolIds.includes("call_inside"), false)
        assert.equal(op.manageableMessageIds.includes("msg_after"), true)
    })

    it("uses callback delivery age at both sides of the configured boundary", async () => {
        const run = async (ageSteps: number): Promise<boolean> => {
            const episode = taskEpisode(10 + ageSteps * 10)
            const aging = Array.from({ length: ageSteps }, (_, index) =>
                assistant(`msg_callback_age_${ageSteps}_${index}`, 20 + index, [step()]),
            )
            const messages = [
                user(`msg_open_callback_${ageSteps}`, 1, "earlier instruction"),
                episode.source,
                episode.callback,
                ...aging,
                user(`msg_current_callback_${ageSteps}`, 100, "current instruction"),
            ]
            const state = stateFor(messages)
            const { op } = await compress(
                messages,
                state,
                configFor({ steps: 2 }),
                2,
                2 + aging.length,
            )
            return op.manageableMessageIds.includes(episode.callback.info.id)
        }

        assert.equal(await run(1), false, "age 1 remains inside a 2-step hold")
        assert.equal(await run(2), true, "age 2 is the exact release boundary")
    })

    it("allPromoted does not lift sync/callback step holds; resetActive lifts both", async () => {
        const run = async (resetActive: boolean): Promise<{ sync: boolean; callback: boolean }> => {
            const episode = taskEpisode(resetActive ? 60 : 40)
            const sync = assistant(`msg_reset_sync_${resetActive}`, resetActive ? 62 : 42, [
                step(),
                toolPart(`call_reset_sync_${resetActive}`),
            ])
            const messages = [
                user(`msg_open_reset_${resetActive}`, 1, "earlier instruction"),
                episode.source,
                episode.callback,
                sync,
                assistant(`msg_reset_free_${resetActive}`, 70, [text("free sibling")]),
                user(`msg_current_reset_${resetActive}`, 80, "current instruction"),
            ]
            const state = stateFor(messages)
            state.allPromoted = true
            state.resetActive = resetActive
            const { op } = await compress(messages, state, configFor({ steps: 2 }), 2, 4)
            return {
                sync: op.manageableMessageIds.includes(sync.info.id),
                callback: op.manageableMessageIds.includes(episode.callback.info.id),
            }
        }

        assert.deepEqual(await run(false), { sync: false, callback: false })
        assert.deepEqual(await run(true), { sync: true, callback: true })
    })

    it("reads file paths from raw input after FIFO eviction and holds only the matching sibling", async () => {
        const secret = toolPart("call_secret", "read", { filePath: "secrets/key.pem" })
        const free = toolPart("call_free", "read", { filePath: "src/free.ts" })
        const mixed = assistant("msg_mixed_tools", 2, [secret, free])
        const messages = [
            user("msg_open_file", 1, "earlier instruction"),
            mixed,
            assistant("msg_file_after", 3, [text("free message after mixed tools")]),
            user("msg_current_file", 4, "current instruction"),
        ]
        const state = stateFor(messages)
        state.toolParameters.set("call_secret", {
            tool: "read",
            parameters: { filePath: "secrets/key.pem" },
            step: 0,
        })
        for (let index = 0; index < 1000; index++) {
            state.toolParameters.set(`cached_${index}`, {
                tool: "read",
                parameters: {},
                step: 0,
            })
        }
        trimToolParametersCache(state)
        assert.equal(
            state.toolParameters.has("call_secret"),
            false,
            "fixture evicted target metadata",
        )
        state.allPromoted = true
        state.resetActive = true

        const { op } = await compress(messages, state, configFor({ patterns: ["**/*.pem"] }), 1, 2)
        assert.equal(op.manageableMessageIds.includes(mixed.info.id), false)
        assert.equal(op.manageableToolIds.includes("call_secret"), false)
        assert.equal(op.manageableToolIds.includes("call_free"), true)
        assert.equal(op.manageableMessageIds.includes("msg_file_after"), true)
    })

    it("fails a sync occurrence closed when duplicate message identity makes chronology ambiguous", async () => {
        const duplicateId = "msg_ambiguous_step"
        const target = assistant(duplicateId, 2, [step(), toolPart("call_unknown_step")])
        const messages = [
            assistant("msg_before_unknown", 1, [text("free before malformed occurrence")]),
            target,
            assistant("msg_known_step", 3, [step(), text("known free message")]),
            assistant(duplicateId, 4, [text("duplicate raw message identity")]),
            user("msg_current_unknown", 5, "current instruction"),
        ]
        const state = stateFor(messages)
        const before = structuredClone(state.stagedOps)
        // The whole raw identity gate now refuses before staging, rather than staging a
        // partial plan around an identity whose chronology cannot be established.
        await assert.rejects(compress(messages, state, configFor({ steps: 1 }), 0, 2), /ambiguous raw call or message identities/)
        assert.deepEqual(state.stagedOps, before, "no target or otherwise-free neighbor is partially staged")
        assert.equal(state.outputAuthority.outputs.revisions.call_unknown_step, undefined)
        assert.deepEqual(state.outputAuthority.records, [])
        // Remove only the identity defect: the free neighbors still reach the producer.
        const unique = structuredClone(messages)
        unique[3].info.id = "msg_unique_later"
        const { op } = await compress(unique, stateFor(unique), configFor({ steps: 1 }), 0, 2)
        assert.equal(op.manageableMessageIds.includes("msg_before_unknown"), true)
        assert.equal(op.manageableMessageIds.includes("msg_known_step"), true)
    })
})

describe("CP-ctx-054 L7b cause-complete empty compress result", () => {
    it("names the same exact refusal for sync and classified/retryable callback compress protection", async () => {
        const syncMessages = [
            user("msg_open_protection", 1, "earlier instruction"),
            assistant("msg_sync_protected", 2, [toolPart("call_sync_protected", "task", {})]),
            user("msg_current_protection", 3, "current instruction"),
        ]
        const syncConfig = configFor()
        syncConfig.tools.compress.protectedTools = ["task"]
        await assertEmptyCompress(
            syncMessages,
            stateFor(syncMessages),
            syncConfig,
            1,
            1,
        )

        const classified = taskEpisode(10)
        const classifiedMessages = [
            user("msg_open_classified", 1, "earlier instruction"),
            classified.source,
            classified.callback,
            user("msg_current_classified", 20, "current instruction"),
        ]
        assert.equal(
            classifyAsyncCallbacks(classifiedMessages).get(classified.callback.info.id)?.kind,
            "classified",
        )
        const classifiedConfig = configFor()
        classifiedConfig.tools.compress.protectedTools = ["task"]
        await assertEmptyCompress(
            classifiedMessages,
            stateFor(classifiedMessages),
            classifiedConfig,
            2,
            2,
        )

        const retryable = taskEpisode(30, "running")
        const retryableMessages = [
            user("msg_open_retryable", 21, "earlier instruction"),
            retryable.source,
            retryable.callback,
            user("msg_current_retryable", 40, "current instruction"),
        ]
        assert.equal(
            classifyAsyncCallbacks(retryableMessages).get(retryable.callback.info.id)?.kind,
            "retryable",
        )
        const retryableConfig = configFor()
        retryableConfig.tools.compress.protectedTools = ["task"]
        await assertEmptyCompress(
            retryableMessages,
            stateFor(retryableMessages),
            retryableConfig,
            2,
            2,
        )
    })

    it("reaches the exact refusal through user-message protection", async () => {
        const messages = [
            user("msg_old_user", 1, "protected earlier instruction"),
            assistant("msg_between_users", 2, [text("outside range")]),
            user("msg_current_user", 3, "current instruction"),
        ]
        const value = configFor()
        value.protectedUserMessages = true
        await assertEmptyCompress(messages, stateFor(messages), value, 0, 0)
    })

    it("reaches the exact refusal through a file-pattern hold", async () => {
        const messages = [
            user("msg_open_file_empty", 1, "earlier instruction"),
            assistant("msg_file_empty", 2, [
                toolPart("call_file_empty", "read", { filePath: "secrets/private.pem" }),
            ]),
            user("msg_current_file_empty", 3, "current instruction"),
        ]
        await assertEmptyCompress(
            messages,
            stateFor(messages),
            configFor({ patterns: ["**/*.pem"] }),
            1,
            1,
        )
    })

    it("reaches the refusal through an ordinary recent step hold, and names where the hold starts (CP-ctx-066 P6(c))", async () => {
        const messages = [
            user("msg_open_step_empty", 1, "earlier instruction"),
            assistant("msg_step_empty", 2, [step(), toolPart("call_step_empty")]),
            user("msg_current_step_empty", 3, "current instruction"),
        ]
        await assertNamedStepHold(
            messages,
            stateFor(messages),
            configFor({ steps: 2 }),
            1,
            1,
            ref(1),
        )
    })

    it("CP-ctx-066 P6(c): after a Task-protected message, names the LATER message a known step hold retains", async () => {
        const messages = [
            user("msg_open_named", 1, "earlier instruction"),
            // The host writes every step of a turn to one assistant message, so this Task call sits
            // at step 1 and has aged out of a two-step hold by the time the next message arrives.
            assistant("msg_task_named", 2, [
                step(),
                toolPart("call_task_named", "task", {}),
                step(),
                step(),
                step(),
            ]),
            assistant("msg_held_named", 3, [step(), toolPart("call_held_named")]),
            user("msg_current_named", 4, "current instruction"),
        ]
        const value = configFor({ steps: 2 })
        value.tools.compress.protectedTools = ["task"]
        const state = stateFor(messages)
        const chronology = stepChronology(state, messages, new Set<string>(), {
            includeToolParts: true,
        })
        const stepOf = (callID: string) =>
            chronology.toolOccurrences.find((o) => o.part.callID === callID)?.step
        assert.equal(state.currentStep, 5, "FIXTURE GUARD: five steps")
        assert.equal(
            stepOf("call_task_named"),
            1,
            "FIXTURE GUARD: the Task call is outside the two-step hold",
        )
        assert.equal(stepOf("call_held_named"), 5, "FIXTURE GUARD: the later output is inside it")
        await assertNamedStepHold(messages, state, value, 1, 2, ref(2))
    })

    it("CP-ctx-066 P6(c): names a Task callback that a known step hold retains", async () => {
        const episode = taskEpisode(10)
        const messages = [
            user("msg_open_callback_named", 1, "earlier instruction"),
            episode.source,
            episode.callback,
            user("msg_current_callback_named", 20, "current instruction"),
        ]
        assert.equal(
            classifyAsyncCallbacks(messages).get(episode.callback.info.id)?.kind,
            "classified",
        )
        // `task` is not compress-protected in `configFor`, so only the step hold retains the callback.
        await assertNamedStepHold(
            messages,
            stateFor(messages),
            configFor({ steps: 2 }),
            2,
            2,
            ref(2),
        )
    })

    it("reaches the exact refusal when duplicate message identity makes step chronology unknown", async () => {
        const duplicate = "msg_unknown_empty"
        const messages = [
            user("msg_open_unknown_empty", 1, "earlier instruction"),
            assistant(duplicate, 2, [text("earlier duplicate outside the resolved range")]),
            assistant(duplicate, 3, [step(), toolPart("call_unknown_empty")]),
            user("msg_current_unknown_empty", 4, "current instruction"),
        ]
        await assertEmptyCompress(
            messages,
            stateFor(messages),
            configFor({ steps: 1 }),
            2,
            2,
            { startRef: "msg0001", endRef: "msg0001" },
        )
    })

    it("reaches the exact refusal through tool-ref preserve", async () => {
        const target = toolPart("call_preserve_tool")
        const messages = [
            user("msg_open_preserve_tool", 1, "earlier instruction"),
            assistant("msg_preserve_tool", 2, [target]),
            user("msg_current_preserve_tool", 3, "current instruction"),
        ]
        const state = stateFor(messages)
        // CP-ctx-061 — a PRODUCIBLE ref, and no body-map seed. The retired fixture hand-wrote
        // `msg0001-ABCDEF` into `manageableIdMap`, an address the mint could never issue for
        // `call_preserve_tool` (its stripped form is `preserve_tool`, so the six-character
        // fragment is `preser`). That only resolved because the old lookup bypassed identity
        // entirely. Dropping the seed is the point: compress must reach its refusal through
        // real identity resolution, proving `preserve` no longer depends on body admission.
        const compoundRef = "msg0001-preser"
        await assertEmptyCompress(messages, state, configFor(), 1, 1, {
            preserve: [compoundRef],
        })
    })

    it("reaches the exact refusal through message-ref preserve", async () => {
        const messages = [
            user("msg_open_preserve_message", 1, "earlier instruction"),
            assistant("msg_preserve_message", 2, [text("preserved whole message")]),
            user("msg_current_preserve_message", 3, "current instruction"),
        ]
        await assertEmptyCompress(messages, stateFor(messages), configFor(), 1, 1, {
            preserve: ["msg0001"],
        })
    })

    it("stages when one eligible sibling remains instead of emitting the empty result", async () => {
        const held = toolPart("call_held_sibling", "task", {})
        const free = toolPart("call_free_sibling", "read", {})
        const messages = [
            user("msg_open_mixed_empty", 1, "earlier instruction"),
            assistant("msg_mixed_empty", 2, [held, free]),
            user("msg_current_mixed_empty", 3, "current instruction"),
        ]
        const value = configFor()
        value.tools.compress.protectedTools = ["task"]
        const { op } = await compress(messages, stateFor(messages), value, 1, 1)
        assert.deepEqual(op.manageableMessageIds, [])
        assert.deepEqual(op.manageableToolIds, ["call_free_sibling"])
    })
})

/**
 * Integration verification item 2 — PRODUCER-ADJACENT coverage for the evidence-collection
 * split. `output-authority-evidence.test.ts`-style pure tests (in
 * `tests/exact-candidate-topology.test.ts`) already prove `buildOutputAuthorityEvidence` itself
 * folds independently-supplied `stepHeldMessageIds`/`callbackHeldMessageIds` into canonical
 * `['step-hold','callback-hold']`; these prove `compress.ts`'s REAL classification pass — not a
 * hand-supplied fact set — actually produces that combination (and the previously-omitted
 * `retryable` case) from a genuinely classified callback message.
 */
describe("integration verification item 2 — the evidence pass records step-hold and callback-hold as INDEPENDENT bases, and covers the retryable branch it previously omitted", () => {
    it("PRODUCER-ADJACENT: a classified, unpromoted callback held by BOTH step age and Task-name protection records BOTH bases for its own parent message, not one collapsed basis", async () => {
        const classified = taskEpisode(10)
        const filler = assistant("msg_filler_combo", 15, [text("plain filler content")])
        const messages = [
            user("msg_open_combo", 1, "earlier instruction"),
            classified.source,
            classified.callback,
            filler,
            user("msg_current_combo", 40, "current instruction"),
        ]
        assert.equal(
            classifyAsyncCallbacks(messages).get(classified.callback.info.id)?.kind,
            "classified",
            "fixture guard: this must classify as an ordinary finalized callback",
        )
        // Generously larger than this fixture's actual message-driven step distance: this test
        // is not pinning the exact age boundary (already covered by
        // `async-callback-promotion.test.ts`'s dedicated §6 boundary tests) — it only needs
        // step-hold to be UNAMBIGUOUSLY true so it coexists with Task-hold.
        const config = configFor({ steps: 50 })
        config.tools.compress.protectedTools = ["task"]
        const state = stateFor(messages)
        const { op } = await compress(messages, state, config, 1, 3)

        assert.equal(
            op.manageableMessageIds.includes(classified.callback.info.id),
            false,
            "control: the callback must still anchor (held)",
        )
        assert.equal(op.manageableMessageIds.includes(filler.info.id), true, "control: filler folded")

        const basis = op.outputAuthorityEvidence.externalBases.find(
            (entry: any) => entry.parentMessageId === classified.callback.info.id,
        )
        assert.ok(basis, "the callback's parent must carry recorded external-basis evidence")
        assert.deepEqual(
            basis.parentBases,
            ["step-hold", "callback-hold"],
            "both independently-applicable bases must be recorded, in canonical order — not a single collapsed basis",
        )
    })

    it("PRODUCER-ADJACENT: a not-yet-finalized (retryable) Task callback, held alongside an eligible sibling, records callback-hold for its own parent message — the branch the evidence pass previously omitted entirely", async () => {
        const retryable = taskEpisode(30, "running")
        const filler = assistant("msg_filler_retryable_ev", 35, [text("plain filler content")])
        const messages = [
            user("msg_open_retryable_ev", 21, "earlier instruction"),
            retryable.source,
            retryable.callback,
            filler,
            user("msg_current_retryable_ev", 40, "current instruction"),
        ]
        assert.equal(
            classifyAsyncCallbacks(messages).get(retryable.callback.info.id)?.kind,
            "retryable",
            "fixture guard: this must classify as the fast-callback race, matching the branch under test",
        )
        const config = configFor()
        config.tools.compress.protectedTools = ["task"]
        const state = stateFor(messages)
        const { op } = await compress(messages, state, config, 1, 3)

        assert.equal(
            op.manageableMessageIds.includes(retryable.callback.info.id),
            false,
            "control: the retryable callback must still anchor (held)",
        )
        assert.equal(op.manageableMessageIds.includes(filler.info.id), true, "control: filler folded")

        const basis = op.outputAuthorityEvidence.externalBases.find(
            (entry: any) => entry.parentMessageId === retryable.callback.info.id,
        )
        assert.ok(basis, "the retryable callback's parent must carry recorded external-basis evidence")
        assert.deepEqual(
            basis.parentBases,
            ["callback-hold"],
            "the retryable branch, previously omitted from the evidence pass entirely, must now be recorded",
        )
    })
})
