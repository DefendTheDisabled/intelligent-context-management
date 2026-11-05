import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@opencode/schema/session"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { defaultConfig } from "../lib/config"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { admitIcmV2Reading, loadIcmV2State } from "../lib/host/v2/loaded-state"
import { commitIcmV2State, encodeIcmV2StateForSession } from "../lib/host/v2/state-commit"
import { commitLabelTemplate, icmLabelTemplate, labelTemplateHash,
    observeLabelTemplate, labelTemplateIncluded } from "../lib/host/v2/labels"
import type { ContextDomain, LabelTemplate, Reading } from "../lib/host/v2/owner-contract"
import { holdFakeFloorWindow } from "./host-v2-floor-window-fixture"

const template = icmLabelTemplate(defaultConfig), off = { ...template, emit: false }
const tokens = { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
const assistantID = "msg_label_reading" as Reading["assistantMessageID"]
async function fixture(initial: LabelTemplate = off) {
    const rows = [
        { seq: 1, message: decodeRow({ id: "msg_label_source", type: "user", text: "source", time: { created: 1 } }) },
        { seq: 2, message: decodeRow({ id: assistantID, type: "assistant", agent: "build",
            model: facts().model, content: [{ type: "text", text: "answer" }],
            time: { created: 2, completed: 3 }, tokens }) },
    ]
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: initial, owns: async () => true })
    await core.drive.enroll(facts())
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const entry = createIcmV2SessionState()
    entry.ownerState = (await loadIcmV2State(core.domain, SESSION, view)).state
    entry.latestViewRevision = view.revision
    const write = async (labels: LabelTemplate) => {
        const before = await core.domain.view(SESSION, { presented: false })
        const result = await commitLabelTemplate(core.domain, SESSION, before, labels, entry)
        assert.ok(result?.ok)
        return { before, result }
    }
    return { core, entry, view, write }
}

test("R70 enrollment writes labels and their normalized K8 fact in one CAS", async () => {
    const h = await fixture(template)
    h.entry.labelEnrollmentPending = true // Core's enrollment supplied labels before K-8.
    const { before, result } = await h.write(template)
    const saved = await h.core.domain.view(SESSION, { presented: false })
    const state = decodeIcmV2State(saved.state)
    assert.deepEqual(saved.template, template)
    assert.equal(state.labelTemplateBase, before.revision)
    assert.equal(state.labelTemplateHash, labelTemplateHash(template))
    assert.equal(state.writerSessionID, SESSION)
    assert.equal(h.entry.labelEnrollmentPending, false)
    assert.deepEqual(h.entry.ownerState, state)
    assert.equal(labelTemplateIncluded(SESSION, state, template, before.revision), false)
    assert.equal(labelTemplateIncluded(SESSION, state, template, result.revision), true)
})

test("XR3 transfer preserves reading bindings without a fork, independently of foreign K8 normalization", async () => {
    const h = await fixture(template)
    await h.write(off)
    const stored = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const foreign = { ...decodeIcmV2State(stored.state), writerSessionID: "ses_transfer_source" as Session.ID }
    const raw = { ...stored, state: encodeIcmV2StateForSession(foreign.writerSessionID, foreign) }
    assert.equal(raw.fork, undefined, "transfer does not acquire fork provenance")
    const loaded = await loadIcmV2State(h.core.domain, SESSION, raw)
    assert.equal(loaded.state.writerSessionID, SESSION)
    assert.equal(loaded.state.labelTemplateBase, null, "foreign template proof is a separate R50 concern")
    const reading: Reading = { assistantMessageID: assistantID, seq: 2, revision: stored.revision, attempt: 3, tokens }
    assert.strictEqual(admitIcmV2Reading(raw, reading), reading)
    assert.equal(admitIcmV2Reading(raw, reading)!.revision, stored.revision)
    assert.equal(admitIcmV2Reading(raw, reading)!.attempt, 3)
})

test("R70 emit toggle and later state-only write carry the atomic fact unchanged", async () => {
    const h = await fixture()
    await h.write(template)
    const { before } = await h.write(off)
    const expected = { ...h.entry.ownerState }
    const head = await h.core.domain.view(SESSION, { presented: false })
    const result = await commitIcmV2State(h.core.domain, SESSION, { base: head.revision,
        author: { kind: "preparation" }, state: { ...h.entry.ownerState, resetCount: 7 } })
    assert.ok(result.ok)
    const current = await h.core.domain.view(SESSION, { presented: false })
    const state = decodeIcmV2State(current.state)
    assert.equal(state.labelTemplateBase, before.revision)
    assert.equal(state.labelTemplateHash, expected.labelTemplateHash)
    assert.equal(state.writerSessionID, expected.writerSessionID)
    assert.deepEqual(current.template, off)
    assert.equal(state.resetCount, 7)
})

test("R70 actual revert policy persistence keeps the template and fact consistent", async () => {
    const h = await fixture()
    const { before, result } = await h.write(template)
    await h.core.drive.revert(2)
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(view.commits.some((commit) => commit.revision === result.revision), false)
    // Core does not roll back policy state OR its template when deleting an author.
    assert.deepEqual(view.template, template)
    assert.deepEqual(decodeIcmV2State(view.state), h.entry.ownerState)
    assert.equal(labelTemplateIncluded(SESSION, decodeIcmV2State(view.state), template, before.revision), false)
})

test("R70 fork is unknown before and after writer normalization, then resolves past observedBase", async () => {
    const parent = await fixture()
    await parent.write(template)
    const childID = "ses_label_child" as Session.ID
    const copy = parent.core.drive.fork({ sessionID: childID, eventID: "evt_label_fork", through: 2 })
    const child = createFake([], { sessionID: childID, snapshot: copy.snapshot })
    const view = await child.domain.view(childID, { presented: false, boundary: "latest" })
    const observation = observeLabelTemplate(undefined, view.template, view.revision)
    const foreign = decodeIcmV2State(view.state)
    assert.equal(labelTemplateIncluded(childID, foreign, view.template, view.revision, observation), false)
    const loaded = await loadIcmV2State(child.domain, childID, view)
    assert.equal(loaded.state.writerSessionID, childID)
    assert.equal(loaded.state.labelTemplateBase, null)
    assert.equal(loaded.state.labelTemplateHash, null)
    const carried = decodeIcmV2State(encodeIcmV2StateForSession(childID, foreign))
    assert.equal(carried.labelTemplateBase, null)
    assert.equal(carried.labelTemplateHash, null)
    assert.equal(labelTemplateIncluded(childID, loaded.state, view.template, view.revision, observation), false)
    // A real state commit advances the context revision; append alone need not.
    const advanced = await commitIcmV2State(child.domain, childID, { base: view.revision,
        author: { kind: "preparation" }, state: loaded.state })
    assert.ok(advanced.ok)
    const id = "msg_label_child_own" as Reading["assistantMessageID"]
    child.drive.append({ seq: child.drive.snapshot().clock + 1, message: decodeRow({ id, type: "assistant", agent: "build", model: facts().model,
        content: [{ type: "text", text: "child's own answer" }], time: { created: 3, completed: 4 }, tokens }) })
    await child.drive.prepared({ sessionID: childID, assistantMessageID: id, attempt: 1,
        revision: advanced.revision, boundary: facts().model,
        request: { system: [], tools: [], messages: [] } as never })
    child.drive.reading({ assistantMessageID: id, tokens })
    const reading = admitIcmV2Reading(view, (await child.domain.readings(childID, {})).find((reading) => reading.assistantMessageID === id))!
    assert.equal(labelTemplateIncluded(childID, loaded.state, view.template, reading.revision, observation), true)
})

test("R70 late template commit cannot credit a load at its CAS base", async () => {
    const h = await fixture()
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const delayed: Pick<ContextDomain, "commit"> = { commit: async (...args) => {
        await waiting
        return h.core.domain.commit(...args)
    } }
    const pending = commitLabelTemplate(delayed, SESSION, h.view, template, h.entry)
    await h.core.drive.prepared({ sessionID: SESSION, assistantMessageID: assistantID, attempt: 0,
        revision: h.view.revision, boundary: facts().model,
        request: { system: [], tools: [], messages: [] } as never })
    h.core.drive.reading({ assistantMessageID: assistantID, tokens })
    assert.equal(h.entry.ownerState.labelTemplateBase, null)
    release()
    assert.ok((await pending)?.ok)
    const [reading] = await h.core.domain.readings(SESSION, {})
    assert.equal(reading.revision, h.entry.ownerState.labelTemplateBase)
    // The physical >= mutant must fail here: the request still used old labels.
    assert.equal(labelTemplateIncluded(SESSION, h.entry.ownerState, template, reading.revision), false)
})

test("R70 unknown hash and missing fields use only the matching first observation", async () => {
    const h = await fixture()
    await h.write(template)
    const state = { ...h.entry.ownerState, labelTemplateHash: labelTemplateHash(off) }
    const observation = observeLabelTemplate(undefined, template, 10)
    assert.equal(observeLabelTemplate(observation, template, 15), observation)
    assert.equal(labelTemplateIncluded(SESSION, state, template, 10, observation), false)
    assert.equal(labelTemplateIncluded(SESSION, state, template, 11, observation), true)
    assert.equal(labelTemplateIncluded(SESSION, state, template, undefined, observation), false)
    assert.equal(labelTemplateIncluded(SESSION, state, template, 11,
        observeLabelTemplate(undefined, off, 1)), false)
    const { labelTemplateBase: _base, labelTemplateHash: _hash, ...old } = state
    const missing = decodeIcmV2State({ version: 1, blob: old })
    assert.equal(missing.labelTemplateBase, null)
    assert.equal(missing.labelTemplateHash, null)
    assert.equal(labelTemplateIncluded(SESSION, missing, template, 10, observation), false)
})

test("R70 template hash is stable under key order and a known late fact outranks an old observation", async () => {
    const h = await fixture()
    const reversed = Object.fromEntries(Object.entries(template).reverse()) as unknown as LabelTemplate
    assert.equal(labelTemplateHash(template), labelTemplateHash(reversed))
    const { before } = await h.write(template)
    const older = observeLabelTemplate(undefined, template, before.revision - 1)
    assert.equal(labelTemplateIncluded(SESSION, h.entry.ownerState, template, before.revision, older), false)
})

test("R70 rejected template write neither installs its fact nor consumes enrollment", async () => {
    const h = await fixture()
    const original = structuredClone(h.entry.ownerState)
    h.entry.labelEnrollmentPending = true
    await h.core.domain.commit(SESSION, { base: h.view.revision, author: { kind: "preparation" }, records: [] })
    const rejected = await commitLabelTemplate(h.core.domain, SESSION, h.view, template, h.entry)
    assert.ok(rejected && !rejected.ok)
    assert.deepEqual(h.entry.ownerState, original)
    assert.equal(h.entry.labelEnrollmentPending, true)
})

test("P2 QAL labels: real window keeps the template and K8 fact pending until next preRender", async () => {
    const h = await fixture(), attempts: Awaited<ReturnType<typeof commitLabelTemplate>>[] = []
    h.entry.labelEnrollmentPending = true
    const before = structuredClone(h.entry.ownerState)
    const window = await holdFakeFloorWindow(h.core, { ...FOUNDATION_OWNER, owns: async () => true, labels: off,
        hooks: { ...FOUNDATION_OWNER.hooks, preRender: async () => {
            const view = await h.core.domain.view(SESSION, { presented: false })
            attempts.push(await commitLabelTemplate(h.core.domain, SESSION, view, template, h.entry))
        } } })
    try {
        await h.core.drive.preRender(facts())
        assert.equal(attempts.length, 1, "one attempt, never an immediate window retry")
        const refused = attempts[0]!
        assert.ok(refused && !refused.ok)
        if (!refused || refused.ok) return
        assert.deepEqual(refused.rejected.map((item) => item.code), ["floor-window"])
        assert.equal(h.core.drive.status().status, "active", "no thrown preRender behind Core's hook wrapper")
        assert.equal(h.entry.labelEnrollmentPending, true)
        assert.deepEqual(h.entry.ownerState, before)
        const unchanged = await h.core.domain.view(SESSION, { presented: false })
        assert.deepEqual(unchanged.template, off)
        assert.equal(unchanged.state, undefined, "neither half of the atomic template/stamp write landed")
        await window.close()
        await h.core.drive.preRender(facts())
        assert.equal(attempts.length, 2)
        assert.ok(attempts[1]?.ok)
        assert.equal(h.entry.labelEnrollmentPending, false)
        const saved = await h.core.domain.view(SESSION, { presented: false })
        assert.deepEqual(saved.template, template)
        assert.equal(decodeIcmV2State(saved.state).labelTemplateHash, labelTemplateHash(template))
    } finally { await window.dispose() }
})

test("R70 fork regression: a copied parent revision proves neither unknown nor child-owned label inclusion", async () => {
    const parent = await fixture()
    parent.entry.labelEnrollmentPending = true
    const surviving = (await parent.write(off)).result
    const assistant = (id: string, seq: number) => ({ seq, message: decodeRow({ id,
        type: "assistant", agent: "build", model: facts().model,
        content: [{ type: "text", text: "answer" }],
        time: { created: seq, completed: seq + 1 }, tokens }) })
    // Revert advances the context head without adding a commit-table entry.
    const gone = surviving.revision + 10
    parent.core.drive.append(assistant("msg_label_deleted", gone))
    await parent.core.drive.revert(gone)
    const loadedRevision = (await parent.core.domain.view(SESSION, { presented: false })).revision
    const measuredSeq = loadedRevision + 1
    const measuredID = "msg_label_off_measurement" as Reading["assistantMessageID"]
    parent.core.drive.append(assistant(measuredID, measuredSeq))
    assert.equal(parent.core.drive.present().labels.length, 0)
    await parent.core.drive.prepared({ sessionID: SESSION, assistantMessageID: measuredID,
        attempt: 0, revision: loadedRevision, boundary: facts().model,
        request: { system: [], tools: [], messages: [{ role: "user", id: "msg_label_source",
            content: [{ type: "text", text: "source" }] }] } as never })
    parent.core.drive.reading({ assistantMessageID: measuredID, tokens })
    parent.core.drive.append(assistant("msg_label_later_author", measuredSeq + 1))
    await parent.write(template)
    assert.ok(parent.core.drive.present().labels.length > 0)

    const childID = "ses_label_clock_fork" as Session.ID
    const fork = parent.core.drive.fork({ sessionID: childID,
        eventID: "evt_label_clock_fork", through: measuredSeq })
    const child = createFake([], { sessionID: childID, snapshot: fork.snapshot })
    const view = await child.domain.view(childID, { presented: false, boundary: "latest" })
    const reading = admitIcmV2Reading(view, (await child.domain.readings(childID, {})).find((entry) => entry.seq === measuredSeq))!
    assert.ok(reading)
    const entry = createIcmV2SessionState()
    entry.ownerState = (await loadIcmV2State(child.domain, childID, view)).state
    entry.latestViewRevision = view.revision
    const observation = observeLabelTemplate(undefined, view.template, view.revision)
    const unknown = labelTemplateIncluded(childID, entry.ownerState,
        view.template, reading.revision, observation)
    // Exercise R-70's full template-change contract, not a new exposed config key.
    const wider = { ...template, minDigits: template.minDigits + 1 }
    const local = await commitLabelTemplate(child.domain, childID, view, wider, entry)
    assert.ok(local?.ok)
    const current = await child.domain.view(childID, { presented: false })
    assert.equal(entry.ownerState.writerSessionID, childID)
    assert.equal(entry.ownerState.labelTemplateHash, labelTemplateHash(current.template))
    const exact = labelTemplateIncluded(childID, entry.ownerState, current.template, reading.revision)
    assert.deepEqual({ unknown, exact }, { unknown: false, exact: false }, JSON.stringify({
        survivingCommit: surviving.revision, parentLoad: loadedRevision,
        childInitialHead: view.revision, copiedReading: reading.revision,
        childTemplateBase: entry.ownerState.labelTemplateBase, childFinalHead: current.revision,
        parentLoadEmit: false, currentEmit: current.template?.emit,
    }))
})
