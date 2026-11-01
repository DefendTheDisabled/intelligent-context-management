import assert from "node:assert/strict"
import { test } from "node:test"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig } from "../lib/config"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { commitLabelTemplate, icmLabelTemplate } from "../lib/host/v2/labels"
import { createIcmV2State, encodeIcmV2State } from "../lib/host/v2/state"
import type { Reading } from "../lib/host/v2/owner-contract"

const sourceID = "msg_label_source" as Reading["assistantMessageID"]
const readingID = "msg_label_reading" as Reading["assistantMessageID"]
const tokens = { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }

/** C0-accepted owner histories, not a native provider replay. Provider totals are
 * aggregate supplied facts: neither they nor raw rows record which labels an old
 * request contained. This probes ONLY the frozen public read contract, not what
 * a future real Core could expose from an additional durable source. */
async function history(labelsBeforeReading: boolean) {
    const template = icmLabelTemplate(defaultConfig)
    const suffix = (ordinal: number) => template.separator + template.open + template.prefix +
        String(ordinal).padStart(template.minDigits, "0") + template.close
    const rows = [
        { seq: 1, message: decodeRow({ id: sourceID, type: "user", text: "earlier source", time: { created: 1 } }) },
        { seq: 2, message: decodeRow({ id: readingID, type: "assistant", agent: "build",
            model: { providerID: "test", id: "model" }, content: [{ type: "text", text: "answer" }],
            time: { created: 2, completed: 3 }, tokens }) },
    ]
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: { ...template, emit: false }, owns: async () => true })
    await core.drive.enroll(facts())
    const write = async (labels: boolean) => {
        const view = await core.domain.view(SESSION, { presented: false })
        const result = labels ? await commitLabelTemplate(core.domain, SESSION, view, template) :
            await core.domain.commit(SESSION, { base: view.revision, author: { kind: "preparation" },
                records: [], state: encodeIcmV2State(createIcmV2State()) })
        assert.ok(result?.ok)
        return result.revision
    }
    const revision = await write(labelsBeforeReading)
    const prior = { role: "user", id: sourceID, content: [{ type: "text",
        text: "earlier source" + (labelsBeforeReading ? suffix(1) : "") }] } as Message
    const preparedRequest = { system: [], tools: [], messages: [prior] } as unknown as LLMRequest
    await core.drive.prepared({ sessionID: SESSION, assistantMessageID: readingID, attempt: 0,
        revision, boundary: facts().model, request: preparedRequest })
    core.drive.reading({ assistantMessageID: readingID, tokens })
    await write(!labelsBeforeReading)
    return {
        view: await core.domain.view(SESSION, { presented: false, bodies: true, boundary: facts().model }),
        readings: await core.domain.readings(SESSION, {}),
        raw: await core.domain.bodies(SESSION, undefined, { presented: false }),
        presented: await core.domain.bodies(SESSION, undefined, { presented: true, boundary: facts().model }),
        preparedRequest,
        neededPreAnchorLabelGrowth: labelsBeforeReading ? 0 : suffix(1).length,
    }
}

test("R70 C0 probe: current view and reading cannot identify the old measured template", async () => {
    const covered = await history(true), pending = await history(false)
    assert.deepEqual(covered.view, pending.view)
    assert.deepEqual(covered.readings, pending.readings)
    assert.deepEqual(covered.raw, pending.raw)
    assert.deepEqual(covered.presented, pending.presented)
    assert.notDeepEqual(covered.preparedRequest, pending.preparedRequest)
    assert.equal(covered.neededPreAnchorLabelGrowth, 0)
    assert.ok(pending.neededPreAnchorLabelGrowth > 0)
})
