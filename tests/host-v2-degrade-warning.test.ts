import assert from "node:assert/strict"
import { test } from "node:test"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { harness, request } from "./host-v2-services-fixture"
import { pinnedV1 } from "./instruments/icm3-pinned-v1"
import { COMMIT_DEGRADED_USER_WARNING } from "../lib/state/bind"
import { buildUnrenderableBlocksWarning } from "../lib/state/compress-journal"

/**
 * FLAG C - a degraded commit reaches the operator once, as v1's transform drain delivers it.
 *
 * The expected delivery is pinned v1's own transform tail (V `lib/hooks.ts:3068-3080` drains the
 * counter, `:3356-3363` emits through `sendIgnoredMessage`), run from the pinned checkout over v1's
 * own F-6 fixture (V `tests/commit-degrade-observability.test.ts:405-477`). v1's channel is a
 * `noReply`, `ignored` session prompt: operator-visible, never model context. 3.x uses the operator
 * warning the overflow warnings already use; the count and reset are compared with v1's, and the text is
 * v1's with exactly the two claims 3.x does not share removed (`lib/state/bind.ts` F-6; the undo claim's
 * falsification is `tests/host-v2-floor.test.ts` "FLAG C undo").
 */
const v2Text = (v1: string) => {
    const text = v1.replace("without exact journal records", "without exact records")
        .replace(" for the rest of this session and are not exact-undoable.", " for the rest of this session.")
        .replace("carried by its journal record", "carried by its exact record")
    assert.notEqual(text, v1)
    assert.equal(text.split("journal").length, 1, "no v1 journal term survives")
    return text
}
async function pinnedDrain(pending: number) {
    const v1 = await pinnedV1(["lib/hooks.ts"])
    const config = v1.deepCloneConfig(v1.defaultConfig)
    config.compactionAuto = false
    config.contextAwareness.enabled = true
    config.contextAwareness.overflowProtection.enabled = true
    config.contextAwareness.stepProtection = 0
    config.tools.settings.protectedTools = ["task"]
    config.tools.distill.permission = "allow"
    config.tools.distill.showDistillation = false
    config.tools.compress.permission = "ask"
    config.tools.compress.showCompression = false
    config.tools.compress.protectedTools = ["task"]
    config.tools.prune.permission = "allow"
    const state = v1.createTestSessionState()
    state.sessionId = "ses_drain"
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 100_000
    state.pendingDegradeWarnings = pending
    const prompts: any[] = []
    const client = { session: { prompt: async (payload: any) => { prompts.push(payload) } } }
    const logger: any = { info() {}, error() {}, debug() {}, warn() {}, async saveContext() {}, forSession() { return logger } }
    const handler = v1.createChatMessageTransformHandler(client, new Map([["ses_drain", state]]), logger, config)
    await handler({}, { messages: [{
        info: { id: "u1", sessionID: "ses_drain", role: "user", time: { created: 100 }, agent: "build",
            model: { providerID: "anthropic", modelID: "claude" } },
        parts: [{ type: "text", text: "go" }],
    }] })
    const degrade = prompts.filter((p) => JSON.stringify(p ?? "").includes("applied without exact journal records"))
    return { state, degrade, constant: v1.COMMIT_DEGRADED_USER_WARNING as string }
}

/** The native drain: one actual preparation through the request driver's `prepared` hook. */
async function nativeDrain(pending: number, preparations = 1, notes?: Array<{ sessionID: string; text: string }>) {
    const h = await harness(undefined, notes ? { chat: async (sessionID, text) => { notes.push({ sessionID, text }) } } : {})
    try {
        const shown: string[] = []
        for (let n = 0; n < preparations; n++) {
            const facts = await h.prepare()
            if (n === 0) h.services.getState(SESSION).pendingDegradeWarnings = pending
            const before = h.logs.length
            await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: h.reading.assistantMessageID,
                attempt: n + 1, revision: facts.revision, boundary: facts.model, request: request([]) })
            shown.push(...h.logs.slice(before).filter((text) => text === COMMIT_DEGRADED_USER_WARNING))
        }
        return { shown, remaining: h.services.getState(SESSION).pendingDegradeWarnings, logs: h.logs }
    } finally { await h.close() }
}

test("FLAG C: N pending degrades become ONE operator warning, as pinned v1 drains them, and the counter resets", async () => {
    const v1 = await pinnedDrain(2)
    assert.equal(v1.degrade.length, 1, "pinned v1 drains two events to one warning")
    assert.equal(v1.state.pendingDegradeWarnings, 0, "and resets its counter")
    const payload = v1.degrade[0]
    assert.equal(payload.body.noReply, true, "v1 starts no model turn")
    assert.equal(payload.body.parts.length, 1)
    assert.equal(payload.body.parts[0].ignored, true, "v1 keeps it out of the model context: operator-facing")
    assert.equal(payload.body.parts[0].text, v1.constant)
    assert.match(v1.constant, /not exact-undoable/, "pinned v1 makes the undo claim 3.x drops")
    assert.equal(COMMIT_DEGRADED_USER_WARNING, v2Text(v1.constant), "the 3.x text is v1's minus exactly the claims v2 does not share")

    const native = await nativeDrain(2, 2)
    assert.deepEqual(native.shown, [v2Text(v1.degrade[0].body.parts[0].text)], "one warning over two preparations, v1's text as adjusted")
    assert.equal(native.remaining, v1.state.pendingDegradeWarnings)
    assert.ok(native.logs.includes("Degraded commit reported to the operator"), "the debug record v1 writes at its drain")
})

test("FLAG C NEGATIVE CONTROL: with nothing pending, neither pinned v1 nor the native drain warns", async () => {
    const v1 = await pinnedDrain(0)
    assert.equal(v1.degrade.length, 0)
    const native = await nativeDrain(0)
    assert.deepEqual(native.shown, [])
    assert.equal(native.logs.includes("Degraded commit reported to the operator"), false)
})

/**
 * F-17 - per-block render suppressions reach the operator once, as v1's transform drain delivers
 * them (V `lib/hooks.ts:3087-3092`: copy, clear, warn-log, ONE warning naming every block). The
 * text is v1's own builder, unchanged; the warned set, not the drained report, keeps CP-077's
 * applied-call qualification conservative afterwards.
 */
async function pinnedUnrenderableDrain(blockIds: number[]) {
    const v1 = await pinnedV1(["lib/hooks.ts", "lib/state/compress-journal.ts"])
    const config = v1.deepCloneConfig(v1.defaultConfig)
    config.compactionAuto = false
    config.contextAwareness.enabled = true
    const state = v1.createTestSessionState()
    state.sessionId = "ses_drain"
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 100_000
    state.pendingUnrenderableBlockIds = [...blockIds]
    for (const blockId of blockIds) state.unrenderableBlocksWarned.add(blockId)
    const prompts: any[] = [], warnings: Array<{ message: string; detail: unknown }> = []
    const client = { session: { prompt: async (payload: any) => { prompts.push(payload) } } }
    const logger: any = { info() {}, error() {}, debug() {}, warn(message: string, detail: unknown) { warnings.push({ message, detail }) },
        async saveContext() {}, forSession() { return logger } }
    const handler = v1.createChatMessageTransformHandler(client, new Map([["ses_drain", state]]), logger, config)
    await handler({}, { messages: [{
        info: { id: "u1", sessionID: "ses_drain", role: "user", time: { created: 100 }, agent: "build",
            model: { providerID: "anthropic", modelID: "claude" } },
        parts: [{ type: "text", text: "go" }],
    }] })
    const shown = prompts.filter((p) => JSON.stringify(p ?? "").includes("cannot be rendered on this request"))
    return { state, shown, warnings, build: v1.buildUnrenderableBlocksWarning as (ids: readonly number[]) => string }
}

async function nativeUnrenderableDrain(blockIds: number[], preparations = 1, notes?: Array<{ sessionID: string; text: string }>) {
    const h = await harness(undefined, notes ? { chat: async (sessionID, text) => { notes.push({ sessionID, text }) } } : {})
    try {
        const shown: string[] = []
        let suppressedAfter: number[] = []
        for (let n = 0; n < preparations; n++) {
            const facts = await h.prepare()
            const live = h.services.getState(SESSION)
            if (n === 0) {
                live.pendingUnrenderableBlockIds = [...blockIds]
                for (const blockId of blockIds) live.unrenderableBlocksWarned.add(blockId)
                live.renderSuppressedBlockIds = new Set(blockIds) // the render that sighted them (fu2)
            }
            const before = h.logs.length
            await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: h.reading.assistantMessageID,
                attempt: n + 1, revision: facts.revision, boundary: facts.model, request: request([]) })
            shown.push(...h.logs.slice(before).filter((text) => text.includes("cannot be rendered on this request")))
            suppressedAfter = [...h.services.select(SESSION, { kind: "application", projected: live, basis: undefined as any }).suppressed]
        }
        const live = h.services.getState(SESSION)
        return { shown, remaining: live.pendingUnrenderableBlockIds, warned: [...live.unrenderableBlocksWarned],
            suppressedAfter, logs: h.logs }
    } finally { await h.close() }
}

test("F-17: newly suppressed blocks become ONE operator warning naming them, as pinned v1 drains them", async () => {
    const v1 = await pinnedUnrenderableDrain([2, 4])
    assert.equal(v1.shown.length, 1, "pinned v1 drains two blocks to one warning")
    assert.deepEqual(v1.state.pendingUnrenderableBlockIds, [], "and clears its report")
    assert.deepEqual([...v1.state.unrenderableBlocksWarned], [2, 4], "but not its once-per-block warned set")
    const payload = v1.shown[0]
    assert.equal(payload.body.noReply, true, "v1 starts no model turn")
    assert.equal(payload.body.parts[0].ignored, true, "v1 keeps it out of the model context: operator-facing")
    assert.equal(payload.body.parts[0].text, v1.build([2, 4]))
    assert.equal(buildUnrenderableBlocksWarning([2, 4]), v1.build([2, 4]), "3.x restores v1's text unchanged")
    assert.equal(buildUnrenderableBlocksWarning([7]), v1.build([7]), "and its singular form")
    assert.deepEqual(v1.warnings.filter((w) => w.message === "Unrenderable compression blocks reported to the operator")
        .map((w) => w.detail), [{ blockIds: [2, 4] }])

    const native = await nativeUnrenderableDrain([2, 4], 2)
    assert.deepEqual(native.shown, [payload.body.parts[0].text], "one warning over two preparations, v1's text")
    assert.deepEqual(native.remaining, v1.state.pendingUnrenderableBlockIds)
    assert.deepEqual(native.warned, [...v1.state.unrenderableBlocksWarned])
    assert.ok(native.logs.includes("Unrenderable compression blocks reported to the operator"), "the record v1 writes at its drain")
    assert.deepEqual(native.suppressedAfter, [2, 4], "the drain leaves CP-077's per-render suppression alone")
})

test("F-17 NEGATIVE CONTROL: with nothing newly suppressed, neither pinned v1 nor the native drain warns", async () => {
    const v1 = await pinnedUnrenderableDrain([])
    assert.equal(v1.shown.length, 0)
    const native = await nativeUnrenderableDrain([])
    assert.deepEqual(native.shown, [])
    assert.equal(native.logs.includes("Unrenderable compression blocks reported to the operator"), false)
})

// Q-AT: v1 put both warnings in chat (V `lib/hooks.ts:972-990` emitUserFacingWarnings via sendIgnoredMessage).
// Where Core stores user-only notes, each drain is ONE note to its session with v1's text, never the toast.
test("Q-AT: on a note-aware Core each drained warning is one chat note with v1's text, not a toast", async () => {
    const v1 = await pinnedDrain(2)
    const degradeNotes: Array<{ sessionID: string; text: string }> = []
    const degrade = await nativeDrain(2, 2, degradeNotes)
    assert.deepEqual(degradeNotes, [{ sessionID: SESSION, text: v2Text(v1.degrade[0].body.parts[0].text) }])
    assert.deepEqual(degrade.shown, [], "no operator toast")
    assert.equal(degrade.remaining, 0)
    const blocks = await pinnedUnrenderableDrain([2, 4])
    const blockNotes: Array<{ sessionID: string; text: string }> = []
    const unrenderable = await nativeUnrenderableDrain([2, 4], 2, blockNotes)
    assert.deepEqual(blockNotes, [{ sessionID: SESSION, text: blocks.shown[0].body.parts[0].text }])
    assert.deepEqual(unrenderable.shown, [], "no operator toast")
})