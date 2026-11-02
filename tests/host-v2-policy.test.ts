import assert from "node:assert/strict"
import { test } from "node:test"
import {
    V2_HOST_BINDING,
    setHostToolBinding,
    configuredTool,
    semanticToolInList,
    hostToolIs,
} from "../lib/host/tool-binding"
import { createSessionState } from "../lib/state/state"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { handlePromote } from "../lib/commands/promote"
import { assignMessageRefs } from "./message-refs-fixture"
import { getLastUserMessage } from "../lib/shared-utils"
import { isUserAuthoredMessage } from "../lib/messages/utils"
import { extractParameterKey } from "../lib/messages/utils"
import type { WithParts } from "../lib/state/types"

test("binding/config-both-vocabularies", () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        for (const [native, legacy] of [
            ["shell", "bash"],
            ["subagent", "task"],
            ["patch", "apply_patch"],
        ]) {
            for (const spelling of [native, legacy]) {
                assert.equal(configuredTool([spelling], native), true)
                assert.equal(semanticToolInList([spelling], legacy), true)
                assert.equal(
                    configuredTool([spelling], legacy),
                    false,
                    "legacy-special plugin names do not inherit native semantics",
                )
            }
            assert.equal(hostToolIs(native, legacy), true)
            assert.equal(hostToolIs(legacy, legacy), false)
        }
        assert.equal(configuredTool(["other"], "read"), false)
    } finally {
        restore()
    }
    assert.equal(configuredTool(["task"], "task"), true)
    assert.equal(configuredTool(["subagent"], "task"), false)
})

test("binding/selectors: retained policy selectors on the v1-shaped view", () => {
    const message = {
        info: {
            id: "u",
            sessionID: "ses",
            role: "user",
            time: { created: 1 },
            agent: "build",
            model: { providerID: "test", modelID: "model" },
        },
        parts: [{ id: "p", messageID: "u", sessionID: "ses", type: "text", text: "authored" }],
    } as WithParts
    assert.equal(isUserAuthoredMessage(message), true)
    assert.equal(getLastUserMessage([message]), message)
    assert.equal(getLastUserMessage([]), null)
    // TODO(C-6): selectors over mapped Core rows, including stored notices and callbacks.
})

test("binding/labels: native subagent metadata uses the task label branch", () => {
    const legacyLabel = extractParameterKey("task", { description: "inspect source" })
    const restore = setHostToolBinding(V2_HOST_BINDING)
    try {
        assert.equal(
            extractParameterKey("subagent", { description: "inspect source" }),
            legacyLabel,
        )
        assert.notEqual(
            extractParameterKey("task", { description: "inspect source" }),
            legacyLabel,
            "a non-native task-named tool does not inherit native semantics",
        )
    } finally {
        restore()
    }
})

test("binding/message-ref-promote: both configured vocabularies expand native calls", async () => {
    const restore = setHostToolBinding(V2_HOST_BINDING)
    const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
    try {
        for (const [native, legacy] of [
            ["subagent", "task"],
            ["shell", "bash"],
        ])
            for (const list of ["settings", "compress"] as const)
                for (const spelling of [native, legacy]) {
                    const messages = [
                        {
                            info: {
                                id: "msg_a",
                                sessionID: "ses",
                                role: "assistant",
                                time: { created: 1, completed: 2 },
                                agent: "build",
                                modelID: "model",
                                providerID: "test",
                                mode: "build",
                                parentID: "",
                                path: { cwd: "", root: "" },
                                cost: 0,
                                tokens: {
                                    input: 1,
                                    output: 1,
                                    reasoning: 0,
                                    cache: { read: 0, write: 0 },
                                },
                            },
                            parts: [
                                {
                                    id: "part",
                                    messageID: "msg_a",
                                    sessionID: "ses",
                                    type: "tool",
                                    tool: native,
                                    callID: "call_native",
                                    state: {
                                        status: "completed",
                                        input: {},
                                        output: "result",
                                        title: "",
                                        metadata: {},
                                        time: { start: 1, end: 2 },
                                    },
                                },
                            ],
                        },
                    ] as WithParts[]
                    const state = createSessionState(),
                        config = deepCloneConfig(defaultConfig)
                    state.sessionId = "ses"
                    state.currentStep = 20
                    state.contextAwareness.managementPhaseActive = true
                    assignMessageRefs(state, messages)
                    config.tools.settings.protectedTools = []
                    config.tools.compress.protectedTools = []
                    config.tools[list].protectedTools = [spelling]
                    state.toolParameters.set("call_native", {
                        tool: native,
                        parameters: {},
                        step: 0,
                        tokenCount: 12,
                    })
                    const result = await handlePromote({
                        client: {},
                        state,
                        config,
                        logger,
                        sessionId: "ses",
                        messages,
                        args: ["msg0000"],
                    })
                    assert.equal(
                        result.success,
                        true,
                        `${native}/${list}/${spelling}: ${result.message}`,
                    )
                    assert.equal(state.promotedCallIds.has("call_native"), true)
                }
    } finally {
        restore()
    }
})

// Retired P cases: maxTokens refit, summary certification, converter/writer/cleanup
// and producer instruments. TODO(C-6/C-11): Core-backed reader/accounting coverage.
