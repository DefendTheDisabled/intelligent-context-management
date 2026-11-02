import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { icmLabelTemplate } from "../lib/host/v2/labels"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { mapSourceRow } from "../lib/host/v2/evidence"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"

const logger = { info() {}, debug() {}, warn() {}, error() {} } as unknown as Logger
const echo = `<${"icm-id"}>msg1234</${"icm-id"}>`
const sourceText = `before ${echo} after`

for (const kind of ["errored assistant", "incomplete reasoning"] as const) {
    test(`R60: ${kind} text strips echoes and equals Core fake presentation`, async () => {
        const target = decodeRow({
            id: "msg_r60_target", type: "assistant", agent: "build", model: facts().model,
            time: { created: 20, completed: 21 },
            ...(kind === "errored assistant" ? { error: { type: "api", message: "fixture failure" } } : {}),
            content: [
                ...(kind === "incomplete reasoning" ? [{ type: "reasoning", text: "thinking", time: { created: 20 } }] : []),
                { type: "text", text: sourceText },
            ],
        })
        assert.equal(target.type, "assistant")
        if (target.type !== "assistant") throw new Error("R60 fixture must be an assistant")
        if (kind === "errored assistant") assert.ok(target.error)
        else assert.ok(target.content.some((part) => part.type === "reasoning" && part.time?.completed === undefined))
        const core = createFake([
            { seq: 1, message: decodeRow({ id: "msg_r60_goal", type: "user", text: "goal", time: { created: 1 } }) },
            { seq: 2, message: target },
        ], { sessionID: SESSION })
        const config = deepCloneConfig(defaultConfig)
        const registration = await core.domain.register({ ...FOUNDATION_OWNER, labels: icmLabelTemplate(config), owns: async () => true })
        try {
            assert.equal(await core.drive.enroll(facts()), true)
            const slot = createIcmV2SessionState() as RecordsSession
            slot.policy = createSessionState()
            slot.policy.sessionId = SESSION
            const mapped = mapSourceRow(SESSION, target)
            assert.ok(mapped?.host)
            assert.equal("reasoningAsText" in mapped.host.row, false, "the retired translation flag is not source authority")
            const policy = await readPolicyView(core.domain, SESSION, slot, config, logger, "latest")
            const message = policy.messages.find((message) => message.info.id === target.id)
            assert.ok(message)
            const actual = message.parts.filter((part) => part.type === "text").map((part) => part.text)
            const presented = core.drive.present().rows.find((row) => row.message.id === target.id)?.message
            assert.ok(presented?.type === "assistant")
            if (presented.type !== "assistant") throw new Error("Core must retain the assistant text")
            const expected = presented.content.filter((part) => part.type === "text").map((part) => part.text)
            assert.deepEqual(actual, ["before  after"])
            assert.deepEqual(actual, expected, "ICM's fresh policy view equals the actual fake presentation")
            const raw = await core.domain.bodies(SESSION, [target.id], { presented: false })
            assert.ok(raw[0]?.type === "assistant")
            if (raw[0].type !== "assistant") throw new Error("raw assistant evidence must survive")
            assert.ok(raw[0].content.some((part) => part.type === "text" && part.text === sourceText), "raw evidence is unchanged")
        } finally {
            await registration.dispose()
        }
    })
}
