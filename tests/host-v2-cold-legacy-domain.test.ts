/** Pinned-v1 historical admission, not a deployed Native/M3 producer claim.
 * Sidecar writes use only the actual v1 save API under the isolated XDG preload. */
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { isAbsolute, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import { loadA3V1, A3_V1_PIN, A3_HOST_PIN } from "./host-v2-a3-v1"
import { loadA3HostConversion } from "./host-v2-a3-phaseb-host"
import { harness, id, row, usage, model } from "./host-v2-services-fixture"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import type { PreRenderFacts } from "../lib/host/v2/owner-contract"
import { readPolicyView } from "../lib/host/v2/policy-view"

const APPROVED_V1 = "C:/ai-work/DTD/context-management/intelligent-context-management"
const ANCHOR = id("legacy_control")
const SUMMARY = "Retained historical legacy evidence; the unavailable anchor is not new authority."
const SID = "ses_cold_legacy_domain"
const logs: Array<{ message: string; detail: unknown }> = []
const logger: any = {
    info() {}, debug() {}, warn() {},
    error(message: string, detail: unknown) { logs.push({ message, detail }) },
    forSession() { return this },
}

async function pinned() {
    const root = process.env.ICM_V1_PHASE_ORACLE ?? APPROVED_V1
    assert.equal(resolve(root).toLowerCase(), resolve(APPROVED_V1).toLowerCase(), "only the approved external v1 oracle")
    const oracle = await loadA3V1(root) // Qualifies all tracked lib/dependency declarations before native imports.
    assert.equal(oracle.evidence.pin, A3_V1_PIN)
    const [transaction, rendering, enrollment] = await Promise.all([
        "state/output-authority-transaction-candidate", "messages/apply-management", "enrollment",
    ].map((name) => import(pathToFileURL(`${root}/lib/${name}.ts`).href)))
    return { ...oracle, transaction, rendering, enrollment }
}

/** Independently authored v1 INPUT, not a v2 mapping used as its own oracle. */
function v1Raw(sid: string, includeAnchor: boolean) {
    const user = (name: string, text: string, created: number) => ({
        info: { id: name, sessionID: sid, role: "user", time: { created }, agent: "build",
            model: { providerID: model.providerID, modelID: model.id } },
        parts: [{ id: `${name}#0`, sessionID: sid, messageID: name, type: "text", text }],
    })
    return [user(id("goal"), "Investigate the evidence", 100),
        ...(includeAnchor ? [user(ANCHOR, "The previously available ordinary source", 200)] : []),
        { info: { id: id("reading"), sessionID: sid, role: "assistant", agent: "build", mode: "build",
            providerID: model.providerID, modelID: model.id, time: { created: 300, completed: 301 }, tokens: usage() },
          parts: [{ id: `${id("reading")}#0`, sessionID: sid, messageID: id("reading"), type: "text", text: "findings" }] },
    ]
}

async function save(oracle: Awaited<ReturnType<typeof pinned>>, sid: string, envelope: any, raw: any[]) {
    assert.ok(process.env.ICM_TEST_TMP_ORIGINAL && process.env.XDG_DATA_HOME, "isolating preload is mandatory before sidecar I/O")
    const path = oracle.persistence.getSessionFilePath(sid)
    const child = relative(process.env.XDG_DATA_HOME, path)
    assert.ok(child && !isAbsolute(child) && !child.startsWith(".."), "the only sidecar write stays under isolated XDG")
    assert.equal(await oracle.persistence.saveCandidateSessionState(sid, envelope, logger, raw), true,
        JSON.stringify(logs))
    return path
}

/** Actual ordinary cold caller: SDK-returned raw -> restore -> check compaction -> Map install.
 * The fake SDK supplies only raw data; no expected graph or selection is returned by it. */
async function cold(oracle: Awaited<ReturnType<typeof pinned>>, sid: string, raw: any[]) {
    let reads = 0
    const before = structuredClone(raw)
    const sessions = new Map()
    const client: any = { session: {
        get: async () => ({ data: { id: sid } }),
        messages: async (input: unknown) => {
            assert.deepEqual(input, { path: { id: sid } })
            reads++
            return { data: structuredClone(raw) }
        },
    } }
    const config = oracle.configuration.deepCloneConfig(oracle.configuration.defaultConfig)
    config.compactionAuto = false
    config.tools.settings.appliedCallPlaceholders = false
    const enroll = oracle.enrollment.createChatMessageEnrollmentHandler(client, sessions, logger,
        config.contextAwareness, [])
    await enroll({ sessionID: sid, agent: "build", model: { providerID: model.providerID, modelID: model.id } }, {})
    assert.equal(reads, 1, "ordinary cold admission reads the real SDK boundary once")
    assert.deepEqual(raw, before, "loading never edits the supplied raw snapshot")
    const state = sessions.get(sid)
    assert.ok(state, "the real enrollment caller publishes only its restored policy")
    assert.equal(state.persistedStateUnreadable, null, JSON.stringify(logs))
    return { state, config }
}

function render(oracle: Awaited<ReturnType<typeof pinned>>, state: any, config: any, raw: any[]) {
    const graph = structuredClone(state.outputAuthority), source = structuredClone(raw)
    const snapshot = oracle.rendering.deriveCurrentCompressionSnapshot(state, raw)
    const messages = structuredClone(raw)
    oracle.rendering.applyManagement(state, logger, config, messages)
    assert.deepEqual(raw, source, "render receives a disposable copy, not mutable source history")
    assert.deepEqual(state.outputAuthority, graph, "suppression never rewrites or drops the journal record")
    const text = messages.flatMap((message: any) => message.parts
        .filter((part: any) => part.type === "text").map((part: any) => part.text)).join("\n")
    return { snapshot, messages, text }
}

test("Legacy cold domain: pinned v1 normalizes and retains a legacy record, then suppresses only its unavailable anchor", async () => {
    const oracle = await pinned(), present = v1Raw(SID, true), absent = v1Raw(SID, false)
    // This is the admitted old-v6 input vocabulary. The actual normalizer creates ALL
    // journal/provenance/integrity fields; this test authors no fingerprints or blocked set.
    const legacy = {
        persistedVersion: 6, agentName: "build", isSubAgent: false,
        stats: { manageTokenCounter: 0, totalManageTokens: 0 },
        manage: { toolIds: [], origins: {}, revisions: {}, regionRevisions: {}, regionEvidence: {} },
        compressionOmissionAuthority: "journal", extractDistillReplacements: {},
        compressSummaries: [{ blockId: 1, anchorMessageId: ANCHOR, summary: SUMMARY }],
        compressJournal: [], legacyCompressedMessageIds: [], nextCompressBlockId: 2,
    }
    const envelope = new oracle.transaction.CandidateSidecarTransaction(Buffer.from(JSON.stringify(legacy)), present)
        .snapshot().candidate
    assert.equal(envelope.graph.records.length, 1)
    assert.equal(envelope.graph.records[0].kind, "legacy-compress")
    assert.equal(envelope.graph.records[0].commit.kind, "legacy-unanchored")
    const path = await save(oracle, SID, envelope, present), bytes = await readFile(path)
    for (const [raw, missing] of [[present, false], [absent, true]] as const) {
        const admitted = await cold(oracle, SID, raw)
        assert.deepEqual(admitted.state.outputAuthority, envelope.graph, "v7 cold admission retains the complete normalized authority")
        const result = render(oracle, admitted.state, admitted.config, raw)
        assert.deepEqual([...result.snapshot.suppressedBlockIds], missing ? [1] : [])
        assert.deepEqual(admitted.state.pendingUnrenderableBlockIds, missing ? [1] : [])
        assert.equal(result.text.includes(SUMMARY), !missing)
        assert.deepEqual(await readFile(path), bytes, "neither cold load nor suppression normalizes away the saved record")
    }
})

type Services = Awaited<ReturnType<typeof harness>>
type LegacyWitness = {
    h: Services; oracle: Awaited<ReturnType<typeof pinned>>; sid: PreRenderFacts["sessionID"]
    graph: Awaited<ReturnType<typeof readPolicyView>>["basis"]["policyGraph"]["graph"]
    view: Awaited<ReturnType<Services["context"]["view"]>>; rawBytes: string; path: string; bytes: Buffer
    shown: ReturnType<Services["core"]["drive"]["present"]>; selected: ReturnType<Services["services"]["select"]>
}

/** One file-local fixture for the positive domain witness and its separate parity obligation. */
async function coreLegacyDomain(inspect: (witness: LegacyWitness) => void | Promise<void>) {
    const oracle = await pinned()
    // The shell class/status/output vocabulary is the decoded public Core fixture used by
    // host-v2-shell-hold. No shell is run: this is a settled native command CONTROL row.
    const control = row(2, "legacy_control", "shell", { shellID: "sh_legacy_control", command: "echo historical",
        status: "exited", exit: 0, metadata: { background: true }, time: { created: 200, completed: 201 },
        output: { output: "", cursor: 0, size: 0, truncated: false } })
    const rows = [row(1, "goal", "user", { text: "Investigate the evidence" }), control,
        row(3, "reading", "assistant", { content: [{ type: "text", text: "findings" }], tokens: usage() })]
    const h = await harness((config) => { config.tools.settings.appliedCallPlaceholders = true }, { rows })
    try {
        const initial = await h.prepare(), sid = initial.sessionID
        const base = await h.context.view(sid, { presented: false, bodies: true, boundary: model })
        const accepted = await h.context.commit(sid, { base: base.revision, author: { kind: "operator" }, records: [
            { id: "legacy_control_carrier", kind: "carrier", anchor: ANCHOR, text: SUMMARY,
                meta: { v: 2, kind: "legacy-compress", blockId: 1 } },
        ] })
        assert.ok(accepted.ok, JSON.stringify(accepted))
        const view = await h.context.view(sid, { presented: false, bodies: true, boundary: model })
        const raw = await h.core.domain.bodies(sid, undefined, { presented: false })
        const rawBytes = JSON.stringify(raw)
        const mapped = mapRows(sid, raw as unknown as StoredRow[], view.rows)
        assert.ok(raw.some((message) => message.id === ANCHOR), "Core retains the physical anchor row")
        assert.equal(mapped.messages.some((message) => message.info.id === ANCHOR), false,
            "the known native control class has no WithParts identity")
        assert.deepEqual(mapped.messages.map((message) => message.info.id), v1Raw(sid, false).map((message) => message.info.id))

        // This executes population selection, the complete v1 graph validator AND its
        // current renderer. A generic historical decoder alone cannot satisfy this assertion.
        const policy = await readPolicyView(h.context, sid, h.owner.sessions.get(sid)!, h.config, h.logger)
        assert.equal(policy.basis.policyGraph.graph.records.length, 1)
        assert.equal(policy.basis.policyGraph.graph.records[0].kind, "legacy-compress")
        assert.deepEqual([...policy.snapshot.suppressedBlockIds], [1])
        const graph = structuredClone(policy.basis.policyGraph.graph)

        // Check the EXACT Native-read record, including its real provenance/integrity,
        // through pinned v1's writer and ordinary cold loader, not just an analogous record.
        const seed = oracle.factory.createSessionState()
        seed.sessionId = `${SID}_native`
        seed.agentName = "build"
        const envelope = oracle.persistence.snapshotPersistedSessionState(seed, undefined, logger)
        envelope.graph = graph
        const path = await save(oracle, seed.sessionId, envelope, v1Raw(seed.sessionId, true))
        const bytes = await readFile(path)
        const admitted = await cold(oracle, seed.sessionId, v1Raw(seed.sessionId, false))
        assert.deepEqual(admitted.state.outputAuthority, graph)
        const expected = render(oracle, admitted.state, admitted.config, v1Raw(seed.sessionId, false))
        assert.deepEqual([...expected.snapshot.suppressedBlockIds], [1])
        assert.deepEqual(admitted.state.pendingUnrenderableBlockIds, [1])
        assert.equal(expected.text.includes(SUMMARY), false)
        assert.deepEqual(await readFile(path), bytes)

        h.services.forget(sid)
        h.owner.sessions.clear()
        const f: PreRenderFacts = { ...initial, revision: view.revision }
        const commits = h.commits.length
        h.clearCalls()
        await h.services.prepareRestoreSelection(f)
        const selected = h.services.select(sid, { kind: "preparation", facts: f })
        assert.deepEqual([...selected.suppressed], [1], "actual same-facts cold selection matches pinned v1's certified suppression")
        assert.equal(h.commits.length, commits, "cold selection neither retires nor hides nor writes K8")
        assert.equal(h.owner.sessions.has(sid), false)
        assert.throws(() => h.services.getState(sid), /lifecycle policy unavailable/)
        assert.equal(h.calls.allBodies, 1, "the nonempty graph needs one full raw read, not an extra proof/render read")
        assert.equal(JSON.stringify(await h.core.domain.bodies(sid, undefined, { presented: false })), rawBytes)
        const kept = await h.core.domain.view(sid, { presented: false, bodies: true, boundary: model })
        assert.ok(kept.records.some((record) => record.id === "legacy_control_carrier" && !record.retired && !record.masked))
        const shown = h.core.drive.present({}, model)

        await h.owner.registration.hooks.preRender(f)
        const actual = createIcmV2Accounting({ context: h.context, config: h.config, logger: h.logger,
            getSlot: () => h.owner.sessions.get(sid)! })
            .select(sid, { kind: "preparation", facts: f })
        assert.deepEqual(actual.suppressed, selected.suppressed, "the independently restored real warm kernel agrees")
        await inspect({ h, oracle, sid, graph, view, rawBytes, path, bytes, shown, selected })
    } finally { await h.close() }
}

test("Legacy cold domain: v1 admits the exact certified Core control-anchor graph and the real cold selector derives nonempty suppression", async (t) => {
    await coreLegacyDomain(({ shown, selected }) => {
        t.diagnostic(JSON.stringify({ corePresentedSummary: shown.rows.some((row) =>
            "text" in row.message && row.message.text === SUMMARY), icmPolicySuppressed: [...selected.suppressed] }))
    })
})

test("Legacy canonical parity: certified suppressed block 1 and ctx_legacy_control_carrier have the same canonical product presence", async (t) => {
    await coreLegacyDomain(async (w) => {
        const { h, oracle, sid, graph } = w
        const before = JSON.stringify(h.core.drive.snapshot()), commits = h.commits.length
        const view = await h.core.domain.view(sid, { presented: false, bodies: true, boundary: model })
        const raw = await h.core.domain.bodies(sid, undefined, { presented: false })
        assert.equal(JSON.stringify(raw), w.rawBytes)
        assert.deepEqual(view.records, w.view.records)
        assert.deepEqual(view.population, w.view.population)
        const mapped = mapRows(sid, raw as unknown as StoredRow[], view.rows)

        // Same exact graph/current mapped raw/model/population as the Core presentation.
        // Save with a present historic anchor; expected current presence is derived below.
        const seed = oracle.factory.createSessionState()
        seed.sessionId = sid
        seed.agentName = "build"
        const envelope = oracle.persistence.snapshotPersistedSessionState(seed, undefined, logger)
        envelope.graph = graph
        const path = await save(oracle, sid, envelope, v1Raw(sid, true)), bytes = await readFile(path)
        const admitted = await cold(oracle, sid, mapped.messages)
        assert.deepEqual(admitted.state.outputAuthority, graph)
        const expected = render(oracle, admitted.state, admitted.config, mapped.messages)

        const shown = h.core.drive.present({}, model), host = loadA3HostConversion()
        assert.equal(host.evidence.hostPin, A3_HOST_PIN)
        const converted = host.convert(shown.rows.map((row) => row.message), raw, shown.labels, model)
        const canonical = host.finish(converted.messages, shown.labels, converted.sources)
        // CP-ctx-074 §2.6's explicit correspondence; never compare whole unlike row arrays.
        const product = { v1Block: 1, record: "legacy_control_carrier", canonical: "ctx_legacy_control_carrier" }
        const productMessages = canonical.messages.filter((message) => canonical.sources.get(message)?.row === product.canonical)
        const canonicalPresent = productMessages.some((message) => message.content.some((part) =>
            part.type === "text" && part.text.includes(SUMMARY)))
        const corePresent = shown.rows.some((row) => row.message.id === product.canonical &&
            "text" in row.message && row.message.text === SUMMARY)
        assert.equal(canonicalPresent, corePresent, "qualified host conversion preserves this emitted synthetic carrier's identity/body")
        assert.equal([...canonical.sources.values()].some((source) => source.row === ANCHOR), false,
            "the actual host converter drops the native shell control, not its synthetic carrier")
        const v1Present = expected.snapshot.view.activeBlocks.has(product.v1Block)
        assert.equal(expected.text.includes(SUMMARY), v1Present, "pinned rendered body agrees with its certified active-product set")

        assert.deepEqual(await readFile(path), bytes)
        assert.deepEqual(await readFile(w.path), w.bytes)
        assert.equal(h.commits.length, commits)
        assert.equal(JSON.stringify(h.core.drive.snapshot()), before, "comparison cannot repair/hide/retire or rewrite Core facts")
        t.diagnostic(JSON.stringify({ product, model, population: view.population, hostPin: host.evidence.hostPin,
            v1Present, canonicalPresent }))
        assert.equal(canonicalPresent, v1Present,
            "CP-ctx-074 §2.6 canonical product-presence parity: v1 block 1 ↔ ctx_legacy_control_carrier")
    })
})
