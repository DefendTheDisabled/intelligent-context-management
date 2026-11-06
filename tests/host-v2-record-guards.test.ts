// Owner: Partner-GPT ses_e6e34f7a8ffeOEXm47JkuIUb3u; purpose: M1b compiler QA.
import assert from "node:assert/strict"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow, fixtureRows } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow as CoreRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView, type RecordsSession } from "../lib/host/v2/policy-view"
import { mapRows, type StoredRow, type MappedRows } from "../lib/host/v2/evidence"
import { authoredAt } from "../lib/host/v2/records/read"
import { readRecordGraph } from "./host-v2-record-oracle"
import {
    compileRecordChange,
    commitFinishedGraph,
    type FinishedGraph,
} from "../lib/host/v2/records/compile"
import { recordsToolBridge } from "../lib/host/v2/records/tool-bridge"
import { recordTestPolicy } from "./host-v2-record-test-policy"
import { CorePreInstallRefusal, CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import type { CoreAuthor, CoreRecord, CoreView, RecordCore } from "../lib/host/v2/records/types"
import { decodeIcmV2State } from "../lib/host/v2/state"
import {
    computeCandidateRecordIntegrity,
    computeStoredSummaryFingerprint,
} from "../lib/state/fingerprints"
import { asyncRegionKey } from "../lib/messages/async-task-return"

// Doctored CoreView tests below exercise reader contracts, NOT acceptance of invalid Core commits.
// Positive source paths are assertion-wrapped so a guard mutation produces ERR_ASSERTION.
type Fake = ReturnType<typeof createFake>
const mid = (name: string) => `msg_${name}` as CoreRow["message"]["id"]
const author = { kind: "tool-call", messageID: mid("execute"), callID: "call_EXEC2" } as const
const boundary = {
    kind: "tool-call",
    messageId: mid("execute"),
    partId: `${mid("execute")}#1`,
    callId: "call_EXEC2",
} as const
const logger: any = { info() {}, debug() {}, error() {}, warn() {}, forSession: () => logger }

async function coldParity(core: Fake) {
    const fresh = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
    const slot = newSlot()
    let policy!: Awaited<ReturnType<typeof readPolicyView>>
    await assert.doesNotReject(async () => {
        policy = await readPolicyView(fresh.domain, SESSION, slot, cfg(), logger)
    })
    const view = await fresh.domain.view(SESSION, { presented: true, boundary: "latest" })
    const bodies = await fresh.domain.bodies(SESSION, undefined, {
        presented: true,
        boundary: "latest",
    })
    const semantic = (messages: typeof policy.messages) =>
        messages.map((message) => ({
            id: /^(ctx_|msg_icm_summary_)/.test(message.info.id) ? "summary" : message.info.id,
            parts: message.parts.flatMap((part): unknown[] =>
                part.type === "text"
                    ? [["text", part.text]]
                    : part.type === "tool"
                      ? [
                            [
                                part.callID,
                                part.state.input,
                                part.state.status === "completed" ? part.state.output : undefined,
                            ],
                        ]
                      : [],
            ),
        }))
    assert.deepEqual(
        semantic(policy.messages),
        semantic(mapRows(SESSION, bodies as unknown as StoredRow[], view.rows).messages),
    )
    assert.deepEqual(
        compileRecordChange(
            policy.basis,
            {
                graph: policy.basis.policyGraph.graph,
                regions: policy.basis.policyGraph.regions,
                state: slot.ownerState,
            },
            { kind: "operator" },
        ).records,
        [],
        "the next compile never re-emits normalized history",
    )
    return policy
}

test("reader F1: non-authored CB-3 and operator sweep grades cold-read, match Core and undo at the Core author", async () => {
    for (const sweep of [false, true]) {
        const h = await fixture()
        const finished = finishOutput(h)
        const revision = finished.graph.outputs.revisions.call_BODY123.revisions[0] as any
        delete revision.authoredKey
        revision.commit = sweep
            ? { kind: "after-part", messageId: mid("execute"), partId: `${mid("execute")}#1` }
            : { kind: "legacy-message", messageId: mid("stage") }
        if (sweep) {
            revision.source = "sweep"
            revision.representation = { kind: "prune" }
        }
        let result!: Awaited<ReturnType<typeof commitFinishedGraph>>
        await assert.doesNotReject(async () => {
            result = await commitFinishedGraph(
                h.core.domain,
                SESSION,
                h.slot,
                h.basis,
                finished,
                sweep ? { kind: "operator" } : author,
                { revalue: nope },
            )
        })
        assert.equal(result.result.ok, true)
        const policy = await coldParity(h.core)
        const rebuilt = policy.basis.history.graph.outputs.revisions.call_BODY123.revisions[0]
        assert.notEqual(rebuilt.source, "migration-barrier")
        assert.deepEqual(
            rebuilt.commit,
            { kind: "legacy-unanchored" },
            "only the v1 grade is normalized; Core owns its exact lifetime",
        )
        assert.equal("authoredKey" in rebuilt ? rebuilt.authoredKey : undefined, undefined)
        assert.deepEqual(rebuilt.representation, revision.representation)
        await h.core.drive.revert(8)
        const undone = await coldParity(h.core)
        assert.equal(undone.basis.history.graph.outputs.revisions.call_BODY123, undefined)
        assert.equal(
            (
                undone.rawMessages
                    .find((m) => m.info.id === mid("body"))!
                    .parts.find((p) => p.type === "tool") as any
            ).state.output,
            "raw output",
        )
    }
})

test("reader F2: exact units bound to unmapped Core control tails use the preceding mapped request tail", async () => {
    const samples = fixtureRows()
    for (const type of ["system", "agent-switched", "model-switched", "shell", "compaction"]) {
        const sample = samples.find(
            (entry) =>
                entry.message.type === type &&
                (type !== "compaction" || (entry.message as any).status !== "completed"),
        )
        assert.ok(sample, `real-schema fixture for ${type}`)
        for (const kind of ["operator", "preparation"] as const) {
            const h = await fixture([...rows(), { ...sample, seq: 9 }])
            const finished = finishExact(h)
            if (kind === "preparation") h.core.drive.bound(sample.message.id)
            let result!: Awaited<ReturnType<typeof commitFinishedGraph>>
            await assert.doesNotReject(async () => {
                result = await commitFinishedGraph(
                    h.core.domain,
                    SESSION,
                    h.slot,
                    h.basis,
                    finished,
                    { kind } as CoreAuthor,
                    { revalue: nope },
                )
            })
            assert.equal(
                result.result.ok,
                true,
                `${type}/${kind}: ${JSON.stringify(result.result)}`,
            )
            const policy = await coldParity(h.core)
            const record = policy.basis.history.graph.records[0] as any
            assert.equal(record.commit.kind, "request-tail", `${type}/${kind}`)
            assert.equal(record.commit.messageId, mid("execute"))
            assert.equal(record.authoredKey.partId, `${mid("stage")}#2`)
            await h.core.drive.revert(9)
            assert.equal(
                (await coldParity(h.core)).basis.history.graph.records.length,
                0,
                "Core-bound control-row lifetime, not the proxy's lifetime",
            )
        }
    }
})
const nope = async (): Promise<never> => {
    throw new Error("Unexpected normalization")
}
const cfg = () => {
    const value = structuredClone(defaultConfig)
    value.contextAwareness.stepProtection = 0
    value.stepProtection.enabled = false
    value.manageNotification = "off"
    return value
}
function newSlot() {
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState()
    slot.policy.sessionId = SESSION
    slot.policy.contextAwareness.managementPhaseActive = true
    return slot
}
const row = (seq: number, name: string, type: string, extra = {}): CoreRow => ({
    seq,
    message: decodeRow({
        id: mid(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant"
            ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] }
            : {}),
        ...extra,
    }),
})
const tool = (id: string, name = "read", input: object = {}) => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: "raw output" }] },
    time: { created: 1, completed: 2 },
})
const rows = () => [
    row(1, "goal", "user", { text: "goal" }),
    row(2, "body", "assistant", { content: [tool("call_BODY123")] }),
    row(3, "target", "synthetic", { text: "removable text" }),
    row(4, "other", "assistant", { content: [tool("call_OTHER123")] }),
    row(5, "stage", "assistant", {
        content: [
            { type: "reasoning", text: "plan" },
            tool("call_STAGE", "extract-distill"),
            tool("call_COMPRESS", "compress"),
            tool("call_PRUNE", "prune"),
        ],
    }),
    row(8, "execute", "assistant", {
        content: [
            tool("call_EXEC1", "execute-management"),
            tool("call_EXEC2", "execute-management"),
        ],
    }),
]
/** `unseen` names a row Core holds that the basis read does not show: the stale-read half of a normalization
 * scenario. Core's append-only clock cannot fill a gap BETWEEN existing rows after enrollment, so an "interior
 * raw arrival" is a row present from the start that the compiler's read missed. */
async function fixture(source = rows(), unseen?: string) {
    const core = createFake(source, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, labels: null })
    await core.drive.enroll(facts())
    const slot = newSlot()
    const seen: RecordCore = unseen === undefined ? core.domain : {
        ...core.domain,
        view: async (session, options) => {
            const view = await core.domain.view(session, options)
            return { ...view, rows: view.rows.filter((item) => item.id !== mid(unseen)) }
        },
        bodies: async (session, ids, options) =>
            (await core.domain.bodies(session, ids, options)).filter((item) => item.id !== mid(unseen)),
    }
    let read!: Awaited<ReturnType<typeof readPolicyView>>
    await assert.doesNotReject(async () => {
        read = await readPolicyView(seen, SESSION, slot, cfg(), logger)
    })
    return { core, slot, basis: read.basis }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
function stage(h: Fixture, callID: string) {
    let key!: ReturnType<typeof authoredAt>
    assert.doesNotThrow(() => {
        key = authoredAt(h.basis.mapped, 5, callID)
    })
    return key
}
async function accepted(core: Fake, records: readonly CoreRecord[], other = {}) {
    const before = await core.domain.view(SESSION, { presented: false })
    let result!: Awaited<ReturnType<Fake["domain"]["commit"]>>
    await assert.doesNotReject(async () => {
        result = await core.domain.commit(SESSION, {
            base: before.revision,
            author,
            records,
            ...other,
        })
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
}
async function evidence(core: Fake) {
    const view = await core.domain.view(SESSION, { presented: false, bodies: true })
    const bodies = await core.domain.bodies(SESSION, undefined, { presented: false })
    return { view, mapped: mapRows(SESSION, bodies as unknown as StoredRow[], view.rows) }
}
function positiveRead(view: CoreView, mapped: MappedRows) {
    let result!: ReturnType<typeof readRecordGraph>
    assert.doesNotThrow(() => {
        result = readRecordGraph(view, mapped)
    })
    return result
}
function refusesRead(view: CoreView, mapped: MappedRows, id: string, detail: RegExp) {
    assert.throws(
        () => readRecordGraph(view, mapped),
        (error: unknown) =>
            error instanceof CoreRecordReadRefusal &&
            error.recordID === id &&
            detail.test(error.detail),
    )
}
function patchMeta(view: CoreView, id: string, change: (meta: any) => void): CoreView {
    const copy = structuredClone(view)
    const entry: any = copy.records.find((record) => record.id === id)!
    change(entry.meta)
    entry.record.meta = structuredClone(entry.meta)
    return copy
}
const outputRecord = (): CoreRecord => ({
    id: "body-revision",
    kind: "replace",
    field: "tool.output",
    target: { messageID: mid("body"), callID: "call_BODY123" },
    value: "reduced product",
    meta: {
        v: 2,
        kind: "tool",
        source: "extract-distill",
        form: "extract-distill",
        authored: { seq: 5, callId: "call_STAGE" },
        executor: "call_EXEC2",
    },
})
function unitRecords(): CoreRecord[] {
    return [
        {
            id: "unit-omit",
            kind: "omit",
            intervals: [{ lo: 3, hi: 3 }],
            unit: "carrier",
            meta: { v: 2, kind: "exact-compress", executor: "call_EXEC2" },
        },
        {
            id: "carrier",
            kind: "carrier",
            anchor: mid("target"),
            text: "summary\n<icm-id>b1</icm-id>",
            meta: {
                v: 2,
                kind: "exact-compress",
                blockId: 1,
                authored: { seq: 5, callId: "call_COMPRESS" },
                executor: "call_EXEC2",
                range: { startSeq: 3, endSeq: 3 },
                direct: [[3, 3]],
                preserve: [],
                effects: [],
            },
        },
    ]
}
function finishOutput(h: Fixture): FinishedGraph {
    const graph = structuredClone(h.basis.policyGraph.graph)
    graph.outputs.revisions.call_BODY123 = {
        renderFrom: 0,
        revisions: [
            {
                representation: { kind: "extract-distill", text: "reduced product" },
                source: "extract-distill",
                authoredKey: stage(h, "call_STAGE"),
                commit: boundary,
            },
        ],
    }
    return { graph, regions: {}, state: h.slot.ownerState }
}
function finishExact(h: Fixture, selected = [mid("target")]): FinishedGraph {
    const graph = structuredClone(h.basis.policyGraph.graph)
    const record: any = {
        kind: "exact-compress",
        createdBlockId: 1,
        authoredKey: stage(h, "call_COMPRESS"),
        selectedSourceMessageIds: selected,
        removableMessageIds: selected,
        retainedMessageIds: [],
        omittedMessageIds: selected,
        marginallyNewlyOmittedMessageIds: selected,
        anchorMessageId: selected[0],
        storedSummary: "summary\n<icm-id>b1</icm-id>",
        consumedBlocks: [],
        preserveEvidence: [],
        outputEffects: selected.flatMap((id) =>
            h.basis.mapped.messages
                .find((message) => message.info.id === id)!
                .parts.flatMap((p) =>
                    p.type === "tool"
                        ? [
                              {
                                  callId: p.callID,
                                  parentMessageId: id,
                                  disposition: "subsumed-by-parent-removal",
                              },
                          ]
                        : [],
                ),
        ),
        commit: boundary,
        originProof: { kind: "bound-candidate", originBoundFingerprint: "guard-fixture" },
        forkLineage: [],
        recordIntegrityFingerprint: "",
    }
    record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
    graph.records.push(record)
    graph.nextCompressBlockId = 2
    return { graph, regions: {}, state: { ...h.slot.ownerState, blockLabelHighWater: 1 } }
}

test("compiler same-batch consumption resolves the newly emitted carrier and masks its omit", async () => {
    const source = rows().map((entry) =>
        entry.seq === 5
            ? row(5, "stage", "assistant", {
                  content: [
                      { type: "reasoning", text: "plan" },
                      tool("call_STAGE", "extract-distill"),
                      tool("call_COMPRESS", "compress"),
                      tool("call_PRUNE", "prune"),
                      tool("call_COMPRESS2", "compress"),
                  ],
              })
            : entry,
    )
    const h = await fixture(source)
    const finished = finishExact(h)
    const first = finished.graph.records[0] as any
    const second = {
        ...first,
        createdBlockId: 2,
        authoredKey: stage(h, "call_COMPRESS2"),
        selectedSourceMessageIds: [],
        removableMessageIds: [],
        marginallyNewlyOmittedMessageIds: [],
        outputEffects: [],
        storedSummary: "consumer summary\n",
        consumedBlocks: [
            {
                blockId: 1,
                producerKind: "exact-compress",
                anchorMessageId: mid("target"),
                storedSummaryFingerprint: computeStoredSummaryFingerprint(first.storedSummary),
            },
        ],
    }
    second.recordIntegrityFingerprint = computeCandidateRecordIntegrity(second)
    finished.graph.records.push(second)
    finished.graph.nextCompressBlockId = 3
    const both = { ...finished, state: { ...finished.state, blockLabelHighWater: 2 } }
    let compiled!: ReturnType<typeof compileRecordChange>
    assert.doesNotThrow(() => {
        compiled = compileRecordChange(h.basis, both, author)
    })
    const carriers = compiled.records.filter((record) => record.kind === "carrier")
    assert.equal(carriers.length, 2)
    const c1 = carriers.find((record) => (record.meta as any).blockId === 1)!
    const c2 = carriers.find((record) => (record.meta as any).blockId === 2)!
    const omits = carriers.map(
        (carrier) =>
            compiled.records.find(
                (record) => record.kind === "omit" && record.unit === carrier.id,
            )!,
    )
    assert.equal(omits.every(Boolean), true)
    assert.deepEqual(compiled.supersede, [
        { by: omits[1].id, ids: [omits[0].id] },
        { by: c2.id, ids: [c1.id] },
    ])
    await accepted(h.core, compiled.records, { supersede: compiled.supersede })
    const cold = await coldParity(h.core)
    assert.deepEqual([...cold.snapshot.view.activeBlocks.keys()], [2])
    assert.deepEqual(
        cold.basis.history.graph.records.map((record: any) => record.createdBlockId),
        [1, 2],
    )
})

test("reader contracts: missing body has typed diagnostic, retired body is absent from HISTORY", async () => {
    const h = await fixture()
    await accepted(h.core, [outputRecord()])
    const { view, mapped } = await evidence(h.core)
    const live = positiveRead(view, mapped)
    assert.equal(live.graph.outputs.revisions.call_BODY123.revisions.length, 1)
    const missing = structuredClone(view) as any
    missing.records[0].record = undefined
    refusesRead(missing, mapped, "body-revision", /ICM record body missing: body-revision/)
    const retired = structuredClone(missing) as any
    retired.records[0].retired = { reason: "owner", rev: view.revision + 1 }
    retired.records[0].meta = undefined
    const history = positiveRead(retired, mapped)
    assert.deepEqual(history.graph.outputs.revisions, {})
    assert.equal(history.graph.records.length, 0)
})

test("reader contracts: exact executor, source/form, and call-parent identity", async () => {
    const h = await fixture()
    await accepted(h.core, [outputRecord()])
    const { view, mapped } = await evidence(h.core)
    const good = positiveRead(view, mapped)
    assert.deepEqual(good.graph.outputs.revisions.call_BODY123.revisions[0].commit, boundary)
    for (const [field, detail] of [
        ["executor", /ICM Core author does not resolve/],
        ["source", /ICM revision metadata missing/],
        ["form", /ICM revision metadata missing/],
    ] as const) {
        const changed = patchMeta(view, "body-revision", (meta) => {
            delete meta[field]
        })
        refusesRead(changed, mapped, "body-revision", detail)
    }
    const wrongParent = structuredClone(view) as any
    wrongParent.records[0].record.target.messageID = mid("other")
    wrongParent.records[0].targets = [mid("other")]
    refusesRead(wrongParent, mapped, "body-revision", /ICM revision target does not resolve/)
})

test("reader exact-unit contracts: required identities, dangling edge, and no legacy-floor leak", async () => {
    const h = await fixture()
    await accepted(h.core, unitRecords())
    const { view, mapped } = await evidence(h.core)
    const good = positiveRead(view, mapped)
    assert.deepEqual(good.graph.legacyCompressedMessageIds, [])
    assert.deepEqual((good.graph.records[0] as any).omittedMessageIds, [mid("target")])
    for (const [field, detail] of [
        ["blockId", /blockId/],
        ["direct", /direct/],
        ["authored", /ICM exact carrier lacks staging call/],
        ["range", /ICM compress range missing/],
    ] as const) {
        const changed = patchMeta(view, "carrier", (meta) => {
            delete meta[field]
        })
        refusesRead(changed, mapped, "carrier", detail)
    }
    const dangling = structuredClone(view) as any
    dangling.records.find((entry: any) => entry.id === "carrier").supersedes = ["absent-carrier"]
    refusesRead(dangling, mapped, "carrier", /ICM consumed carrier missing: absent-carrier/)
    await accepted(h.core, [
        {
            id: "hide",
            kind: "hideCarrier",
            carrier: "carrier",
            meta: {
                v: 2,
                kind: "block-removal",
                blockId: 2,
                authored: { seq: 5, callId: "call_PRUNE" },
                executor: "call_EXEC2",
                edgeOrder: 0,
            },
        },
    ])
    const hidden = await evidence(h.core)
    assert.equal(positiveRead(hidden.view, hidden.mapped).graph.records.length, 2)
    for (const field of ["blockId", "authored"] as const) {
        const changed = patchMeta(hidden.view, "hide", (meta) => {
            delete meta[field]
        })
        refusesRead(changed, hidden.mapped, "hide", /ICM block removal identity missing/)
    }
})

test("compiler preflight contracts: invalid finished fingerprint and changed exact staging identity", async () => {
    for (const kind of ["fingerprint", "staging-part"] as const) {
        const h = await fixture()
        const finished = finishExact(h)
        assert.doesNotThrow(() => compileRecordChange(h.basis, finished, author))
        const record: any = finished.graph.records[0]
        if (kind === "fingerprint") record.recordIntegrityFingerprint = "invalid"
        else {
            record.authoredKey.partId = "not-the-raw-part"
            record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
            assert.throws(
                () => compileRecordChange(h.basis, finished, author),
                /ICM compiler staging identity changed/,
            )
        }
        let commits = 0
        const domain: RecordCore = {
            ...h.core.domain,
            async commit(session, input) {
                commits++
                return h.core.domain.commit(session, input)
            },
        }
        await assert.rejects(
            () =>
                commitFinishedGraph(domain, SESSION, h.slot, h.basis, finished, author, {
                    revalue: nope,
                }),
            (error: unknown) =>
                error instanceof CorePreInstallRefusal &&
                (kind === "fingerprint" ? /fingerprint mismatch/ : /staging identity changed/).test(
                    error.detail,
                ),
        )
        assert.equal(commits, 0, "preflight failure never reaches Core.commit")
    }
})

test("R78 direct intervals bridge absent event seqs, but never an existing unselected row", async () => {
    for (const keep of [false, true]) {
        const base = rows()
        const h = await fixture([
            row(0, "goal", "user", { text: "goal" }),
            row(1, "target", "synthetic", { text: "first direct row" }),
            ...(keep ? [row(3, "kept", "synthetic", { text: "unselected row" })] : []),
            row(4, "second", "synthetic", { text: "second direct row" }),
            ...base.filter((entry) => entry.seq >= 5),
        ])
        const selected = [mid("target"), mid("second")]
        const finished = finishExact(h, selected)
        let installed!: Awaited<ReturnType<typeof commitFinishedGraph>>
        await assert.doesNotReject(async () => {
            installed = await commitFinishedGraph(
                h.core.domain,
                SESSION,
                h.slot,
                h.basis,
                finished,
                author,
                { revalue: nope },
            )
        })
        assert.equal(installed.result.ok, true)
        const carrier = installed.compiled.records.find((record) => record.kind === "carrier")!
        assert.deepEqual(
            (carrier.meta as any).direct,
            keep
                ? [
                      [1, 1],
                      [4, 4],
                  ]
                : [[1, 4]],
        )
        const cold = await coldParity(h.core)
        const rebuilt = cold.basis.history.graph.records[0] as any
        assert.deepEqual(rebuilt.removableMessageIds, selected)
        assert.deepEqual(rebuilt.selectedSourceMessageIds, selected)
        assert.equal(
            cold.messages.some((message) => message.info.id === mid("kept")),
            keep,
        )
        const CHILD = `ses_sparse_direct_${keep}` as typeof SESSION
        const copied = h.core.drive.fork({
            sessionID: CHILD,
            eventID: `evt_sparse_${keep}`,
            through: 8,
        })
        const fork = createFake([], { sessionID: CHILD, snapshot: copied.snapshot })
        const policy = newSlot()
        policy.policy!.sessionId = CHILD
        let read!: Awaited<ReturnType<typeof readPolicyView>>
        await assert.doesNotReject(async () => {
            read = await readPolicyView(fork.domain, CHILD, policy, cfg(), logger)
        })
        const remap = new Map(copied.event.rows)
        assert.deepEqual(
            (read.basis.history.graph.records[0] as any).removableMessageIds,
            selected.map((id) => remap.get(id as any)),
        )
    }
})

test("compiler keepOnly contract: explicit keep-list precedes Core, without normalization", async () => {
    const source = rows()
    source[2] = row(3, "target", "synthetic", {
        text: "goal kickoff",
        metadata: { source: "goal", goalID: "g1" },
    })
    const h = await fixture(source)
    const finished = finishExact(h)
    let compiled!: ReturnType<typeof compileRecordChange>
    assert.doesNotThrow(() => {
        compiled = compileRecordChange(h.basis, finished, author)
    })
    const omit = compiled.records.find((record) => record.kind === "omit")!
    assert.deepEqual(omit.keep, [mid("target")])
    const result = await accepted(h.core, compiled.records)
    assert.ok(result.ok)
    assert.deepEqual(result.normalized, [])
    // Confusable control: same raw goal, but the compiler's view incorrectly lacks the flag.
    const control = await fixture(source)
    const view = {
        ...control.basis.view,
        rows: control.basis.view.rows.map((entry) =>
            entry.id === mid("target") ? { ...entry, keepOnly: false } : entry,
        ),
    }
    const basis = { ...control.basis, view }
    assert.doesNotThrow(() => {
        compiled = compileRecordChange(basis, finishExact(control), author)
    })
    assert.deepEqual(compiled.records.find((record) => record.kind === "omit")!.keep, [])
    const normalized = await accepted(control.core, compiled.records)
    assert.ok(normalized.ok)
    assert.deepEqual(
        normalized.normalized?.map((item) => item.kept),
        [[mid("target")]],
    )
})

test("compiler executor contract: emitted executor selects the second call in a cold reader", async () => {
    const h = await fixture()
    const finished = finishOutput(h)
    await assert.doesNotReject(async () => {
        const result = await commitFinishedGraph(
            h.core.domain,
            SESSION,
            h.slot,
            h.basis,
            finished,
            author,
            { revalue: nope },
        )
        assert.equal(result.result.ok, true)
        assert.equal(result.compiled.records.length, 1)
        assert.equal((result.compiled.records[0].meta as any).executor, "call_EXEC2")
    })
    const cold = createFake([], { sessionID: SESSION, snapshot: h.core.drive.snapshot() })
    await assert.doesNotReject(async () => {
        const read = await readPolicyView(cold.domain, SESSION, newSlot(), cfg(), logger)
        assert.deepEqual(
            read.basis.history.graph.outputs.revisions.call_BODY123.revisions[0].commit,
            boundary,
        )
    })
})

test("compiler write-outcome contract: an accepted-then-thrown commit is NOT pre-install refusal", async () => {
    const h = await fixture()
    const finished = finishOutput(h)
    const failure = new Error("Core transport failed after accepting")
    const before = h.slot.ownerState
    let commits = 0
    const domain: RecordCore = {
        ...h.core.domain,
        async commit(session, input) {
            commits++
            const result = await h.core.domain.commit(session, input)
            assert.equal(result.ok, true)
            throw failure
        },
    }
    await assert.rejects(
        () =>
            commitFinishedGraph(domain, SESSION, h.slot, h.basis, finished, author, {
                revalue: nope,
            }),
        (error: unknown) => error === failure && !(error instanceof CorePreInstallRefusal),
    )
    assert.equal(commits, 1)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).records.length, 1)
    assert.equal(h.slot.ownerState, before, "uncertain outcome is not silently installed in memory")
})

function bridgeInput(h: Fixture, finished = finishOutput(h)) {
    return {
        sessionID: SESSION,
        authorMessageID: mid("execute"),
        callID: "call_EXEC2",
        basis: h.basis,
        projected: {
            ...h.slot.policy!,
            outputAuthority: finished.graph,
            manage: { ...h.slot.policy!.manage, regionRevisions: finished.regions },
        },
        effects: { totalDelta: 10, preAnchorDelta: 8, postAnchorDelta: 2 } as any,
    }
}

test("bridge authority contracts: invocation basis is required; Core refusal stays typed", async () => {
    for (const kind of ["missing-basis", "Core-refusal"] as const) {
        const h = await fixture()
        h.slot.queueBasis = h.basis
        let commits = 0
        const domain: RecordCore = {
            ...h.core.domain,
            async commit() {
                commits++
                return { ok: false, rejected: [{ code: "stale-base", detail: "guard probe" }] }
            },
        }
        const bridge = recordsToolBridge(domain, () => h.slot, cfg(), logger, {
            ...recordTestPolicy,
            revalue: nope,
        })
        const input = bridgeInput(h)
        const owner = h.slot.ownerState
        await assert.rejects(
            () =>
                bridge.commitPolicyGraph({
                    ...input,
                    basis: kind === "missing-basis" ? undefined : input.basis,
                }),
            (error: unknown) =>
                error instanceof CorePreInstallRefusal &&
                (kind === "missing-basis"
                    ? /fresh invocation-local policy basis/
                    : /stale-base/
                ).test(error.detail),
        )
        assert.equal(commits, kind === "missing-basis" ? 0 : 1)
        assert.equal(h.slot.queueBasis, h.basis)
        assert.equal(h.slot.ownerState, owner)
        assert.equal((await h.core.domain.view(SESSION, { presented: false })).records.length, 0)
    }
})

test("bridge high-water contract: durable label 7 survives a policy graph with next ID 1", async () => {
    const h = await fixture()
    h.slot.ownerState = { ...h.slot.ownerState, blockLabelHighWater: 7 }
    h.slot.policy!.stats.totalManageTokens = 3
    const input = bridgeInput(h)
    assert.equal(input.projected.outputAuthority.nextCompressBlockId, 1)
    const bridge = recordsToolBridge(h.core.domain, () => h.slot, cfg(), logger, {
        ...recordTestPolicy,
        revalue: nope,
    })
    await assert.doesNotReject(() => bridge.commitPolicyGraph(input))
    const saved = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(decodeIcmV2State(saved.state).blockLabelHighWater, 7)
    assert.equal(h.slot.ownerState.blockLabelHighWater, 7)
    assert.equal(decodeIcmV2State(saved.state).stats.totalManageTokens, 3)
    h.slot.policy!.stats.totalManageTokens = 99
    assert.equal(h.slot.ownerState.stats.totalManageTokens, 3, "owner stats were cloned")
})

test("bridge normalization contract: failed correction or missing accepted effects cannot install, although X is durable", async () => {
    for (const mode of ["accept", "reject", "throw"] as const) {
        // Real Core normalization: a protected goal row between the two compressed rows was absent from the
        // compiler's valuation. Core holds it from the start and the basis read does not show it (see fixture);
        // readers through `domain` below also do not see it until the first commit, where it "arrives".
        const h = await fixture([
            ...rows().filter((entry) => entry.seq !== 3),
            row(3, "late-goal", "synthetic", { text: "new goal", metadata: { source: "goal", goalID: "g1" } }),
        ], "late-goal")
        h.slot.ownerState = { ...h.slot.ownerState, checkpointEpoch: 4 }
        const finished = finishExact(h, [mid("body"), mid("other")])
        const warnings: { message: string; detail: any }[] = []
        const log = {
            ...logger,
            warn: (message: string, detail: any) => warnings.push({ message, detail }),
        }
        const failure = new Error("injected correction write failure")
        let commits = 0, arrived = false
        const domain: RecordCore = {
            ...h.core.domain,
            view: async (session, options) => {
                const view = await h.core.domain.view(session, options)
                return arrived ? view : { ...view, rows: view.rows.filter((item) => item.id !== mid("late-goal")) }
            },
            bodies: async (session, ids, options) => {
                const bodies = await h.core.domain.bodies(session, ids, options)
                return arrived ? bodies : bodies.filter((item) => item.id !== mid("late-goal"))
            },
            async commit(session, input) {
                commits++
                if (commits === 1) {
                    arrived = true
                    const first = await h.core.domain.commit(session, input)
                    assert.ok(first.ok && first.normalized?.length === 1)
                    return first
                }
                if (mode === "reject") return { ok: false, rejected: [{ code: "stale-base" }] }
                if (mode === "throw") throw failure
                return h.core.domain.commit(session, input)
            },
        }
        const bridge = recordsToolBridge(domain, () => h.slot, cfg(), log, {
            ...recordTestPolicy,
            // Fixture billing still prices nothing; name its existing character counter
            // so this boundary stub supplies the same arithmetic on X and Y.
            valueApplication: async (input) => ({
                ...await recordTestPolicy.valueApplication(input),
                delta: { ...(input.finished.delta as object), counter: input.counter.kind },
            }),
            revalue: async (_sessionID, view, revision) => ({
                state: { ...h.slot.ownerState, checkpointEpoch: 9 },
                delta: { ...(view.commits.find((commit) => commit.revision === revision)!.delta as object), corrected: true },
            }),
        })
        // The successful-Y arm deliberately returns no installation effects. Actual accepted
        // products are covered by the public real-valuer regression, not this boundary stub.
        await assert.rejects(() => bridge.commitPolicyGraph(bridgeInput(h, finished)), (error: any) =>
            !(error instanceof CorePreInstallRefusal) && /durable but normalization is unsettled/.test(error.message))
        assert.equal(commits, mode === "reject" ? 3 : 2, "only a pure stale Y receives the common writer's one retry")
        const saved = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.equal(saved.records.length, 2, "the original omit and carrier remain applied")
        assert.equal(saved.commits.length, mode === "accept" ? 2 : 1)
        assert.equal(h.slot.queueBasis, null)
        assert.equal(decodeIcmV2State(saved.state).checkpointEpoch, mode === "accept" ? 9 : 4)
        assert.equal(h.slot.ownerState.checkpointEpoch, mode === "accept" ? 9 : 4)
        assert.equal(warnings.length, mode === "accept" ? 0 : 1)
        if (mode === "reject") {
            assert.equal(
                warnings[0].message,
                "ICM normalization correction rejected; initial commit is applied",
            )
            assert.equal(warnings[0].detail.rejected[0].code, "stale-base")
        }
        if (mode === "throw") {
            assert.equal(
                warnings[0].message,
                "ICM normalization correction failed; initial commit is applied",
            )
            assert.equal(warnings[0].detail.error, String(failure))
        }
    }
})

test("remaining compiler guards: carrier-less floor bounds, terminal target and migration-only barriers", async () => {
    const h = await fixture()
    const floor = (id: string): FinishedGraph => ({
        graph: { ...structuredClone(h.basis.policyGraph.graph), legacyCompressedMessageIds: [id] },
        regions: {},
        state: h.slot.ownerState,
    })
    assert.doesNotThrow(() => compileRecordChange(h.basis, floor(mid("target")), author))
    assert.throws(
        () =>
            compileRecordChange(h.basis, floor(mid("stage")), {
                kind: "tool-call",
                messageID: mid("stage"),
                callID: "call_STAGE",
            }),
        /floor omit reaches its author or newest row/,
    )
    assert.throws(
        () => compileRecordChange(h.basis, floor(mid("execute")), { kind: "operator" }),
        /floor omit reaches its author or newest row/,
    )
    const source = rows()
    source[1] = row(2, "body", "assistant", {
        content: [
            {
                ...tool("call_BODY123"),
                state: { status: "running", input: {}, metadata: {} },
                time: { created: 1 },
            },
        ],
    })
    const nonterminal = await fixture(source)
    assert.throws(
        () => compileRecordChange(nonterminal.basis, finishOutput(nonterminal), author),
        /target is not terminal: call_BODY123/,
    )
    const barrier = finishOutput(h)
    barrier.graph.outputs.revisions.call_BODY123 = {
        renderFrom: 0,
        revisions: [
            {
                source: "migration-barrier",
                representation: { kind: "raw-baseline" },
                commit: { kind: "legacy-unanchored" },
            },
        ],
    }
    assert.throws(
        () => compileRecordChange(h.basis, barrier, author),
        /does not author migration barriers/,
    )
})

test("compiler region conservation: valid new region emits; unclassified/missing raw refuses before write", async () => {
    for (const kind of ["valid", "unclassified", "missing"] as const) {
        const source = rows()
        const child = "ses_guard_region"
        const envelope = (body: string) =>
            `<subagent sessionID="${child}" state="completed" description="work">\n${body}\n</subagent>`
        if (kind === "valid") {
            const launch = tool("call_LAUNCH", "subagent") as any
            launch.state.metadata = {
                status: "running",
                sessionID: child,
                notificationID: mid("target"),
            }
            source[1] = row(2, "body", "assistant", { content: [launch] })
            source[2] = row(3, "target", "synthetic", {
                text: envelope("raw result"),
                description: "work",
                metadata: { source: "subagent", childID: child, state: "completed" },
            })
        }
        const h = await fixture(source)
        const target = kind === "missing" ? mid("absent") : mid("target")
        const key = asyncRegionKey({
            kind: "async-task-return-region",
            parentMessageId: target,
            partId: `${target}#0`,
            region: "task_result",
        })
        const finished: FinishedGraph = {
            graph: structuredClone(h.basis.policyGraph.graph),
            regions: {
                [key]: [
                    {
                        authoredKey: stage(h, "call_STAGE"),
                        commit: boundary,
                        source: "extract-distill",
                        representation: { kind: "extract-distill", text: "new region product" },
                    },
                ],
            },
            state: h.slot.ownerState,
        }
        let commits = 0
        const domain: RecordCore = {
            ...h.core.domain,
            async commit(session, input) {
                commits++
                return h.core.domain.commit(session, input)
            },
        }
        const apply = () =>
            commitFinishedGraph(domain, SESSION, h.slot, h.basis, finished, author, {
                revalue: nope,
            })
        if (kind === "valid") {
            await assert.doesNotReject(async () => {
                const written = await apply()
                assert.equal(written.result.ok, true)
                assert.equal(written.compiled.records.length, 1)
                const record = written.compiled.records[0]
                assert.ok(record.kind === "replace" && record.field === "text")
                assert.equal(record.target.messageID, target)
                assert.equal(record.value, envelope("new region product"))
            })
            assert.equal(commits, 1, "valid pending key was consumed, not left behind")
            const { view, mapped } = await evidence(h.core)
            const recordID = view.records[0].id
            positiveRead(view, mapped)
            refusesRead(
                patchMeta(view, recordID, (meta) => delete meta.authored),
                mapped,
                recordID,
                /region record malformed/,
            )
            refusesRead(
                view,
                {
                    ...mapped,
                    messages: mapped.messages.filter((message) => message.info.id !== mid("body")),
                },
                recordID,
                /region no longer classifies/,
            )
        } else {
            await assert.rejects(
                apply,
                (error: unknown) =>
                    error instanceof CorePreInstallRefusal &&
                    error.detail.includes("region target does not classify") &&
                    error.detail.includes(key),
            )
            assert.equal(commits, 0, "new unbacked region cannot silently disappear or write")
            assert.equal(
                (await h.core.domain.view(SESSION, { presented: false })).records.length,
                0,
            )
        }
    }
})
