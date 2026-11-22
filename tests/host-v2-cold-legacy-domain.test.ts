/** Pinned-v1 historical admission, not a deployed Native/M3 producer claim.
 * Sidecar writes use only the actual v1 save API under the isolated XDG preload. */
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { isAbsolute, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import { loadA3V1, A3_V1_PIN, A3_HOST_PIN } from "./host-v2-a3-v1"
import { v1PhaseOracle, v1OracleSkip } from "./v1-phase-oracle"
import { loadA3HostConversion } from "./host-v2-a3-phaseb-host"
import { harness, id, row, usage, model } from "./host-v2-services-fixture"
import { createIcmV2Accounting } from "../lib/host/v2/accounting"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import type { PreRenderFacts } from "../lib/host/v2/owner-contract"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { generateStableId } from "../lib/messages/utils"
import { applicationPartition, renderApplicationViews } from "../lib/host/v2/application-accounting"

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
    // The configured pinned oracle, never a silent canonical fallback (tests/v1-phase-oracle.ts).
    const root = v1PhaseOracle()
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

test("Legacy cold domain: pinned v1 normalizes and retains a legacy record, then suppresses only its unavailable anchor", { skip: v1OracleSkip() }, async () => {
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

test("R82 premise: pinned v1 renders the same block at the next real message when no separate Core control row exists", { skip: v1OracleSkip() }, async () => {
    const oracle = await pinned(), sid = `${SID}_next_real`, raw = v1Raw(sid, false)
    assert.equal(raw.some((message) => message.info.id === ANCHOR), false)
    const nextReal = raw[1].info.id
    assert.equal(nextReal, id("reading"))
    const legacy = {
        persistedVersion: 6, agentName: "build", isSubAgent: false,
        stats: { manageTokenCounter: 0, totalManageTokens: 0 },
        manage: { toolIds: [], origins: {}, revisions: {}, regionRevisions: {}, regionEvidence: {} },
        compressionOmissionAuthority: "journal", extractDistillReplacements: {},
        compressSummaries: [{ blockId: 1, anchorMessageId: nextReal, summary: SUMMARY }],
        compressJournal: [], legacyCompressedMessageIds: [], nextCompressBlockId: 2,
    }
    const envelope = new oracle.transaction.CandidateSidecarTransaction(Buffer.from(JSON.stringify(legacy)), raw)
        .snapshot().candidate
    assert.equal(envelope.graph.records[0].anchorMessageId, nextReal)
    const path = await save(oracle, sid, envelope, raw), bytes = await readFile(path)
    const admitted = await cold(oracle, sid, raw)
    assert.deepEqual(admitted.state.outputAuthority, envelope.graph)
    const result = render(oracle, admitted.state, admitted.config, raw)
    assert.deepEqual([...result.snapshot.suppressedBlockIds], [])
    assert.deepEqual([...result.snapshot.view.activeBlocks.keys()], [1])
    assert.equal(result.text.includes(SUMMARY), true)
    assert.equal(result.messages.findIndex((message: any) => message.parts.some((part: any) =>
        part.type === "text" && part.text.includes(SUMMARY))) + 1,
        result.messages.findIndex((message: any) => message.info.id === nextReal),
        "the unchanged v1 renderer places the product immediately before the real anchor")
    assert.deepEqual(await readFile(path), bytes)
})

type Services = Awaited<ReturnType<typeof harness>>
type LegacyWitness = {
    h: Services; oracle: Awaited<ReturnType<typeof pinned>>; sid: PreRenderFacts["sessionID"]
    graph: Awaited<ReturnType<typeof readPolicyView>>["basis"]["policyGraph"]["graph"]
    view: Awaited<ReturnType<Services["context"]["view"]>>; rawBytes: string; path: string; bytes: Buffer
    shown: ReturnType<Services["core"]["drive"]["present"]>; selected: ReturnType<Services["services"]["select"]>
}

/** One file-local fixture for the positive domain witness and its separate parity obligation. */
async function coreLegacyDomain(inspect: (witness: LegacyWitness) => void | Promise<void>, controlAtTail = false) {
    const oracle = await pinned()
    // The shell class/status/output vocabulary is the decoded public Core fixture used by
    // host-v2-shell-hold. No shell is run: this is a settled native command CONTROL row.
    const control = row(controlAtTail ? 4 : 2, "legacy_control", "shell", { shellID: "sh_legacy_control", command: "echo historical",
        status: "exited", exit: 0, metadata: { background: true }, time: { created: 200, completed: 201 },
        output: { output: "", cursor: 0, size: 0, truncated: false } })
    const goal = row(1, "goal", "user", { text: "Investigate the evidence" })
    const reading = row(3, "reading", "assistant", { content: [{ type: "text", text: "findings" }], tokens: usage() })
    const rows = controlAtTail ? [goal, reading, control] : [goal, control, reading]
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
        assert.equal(view.rows.find((row) => row.id === ANCHOR)?.keepOnly, false,
            "mapping absence is not the keepOnly flag: a background shell is also a converter-only control")
        assert.equal(mapped.messages.some((message) => message.info.id === ANCHOR), false,
            "the known native control class has no WithParts identity")
        assert.deepEqual(mapped.messages.map((message) => message.info.id), v1Raw(sid, false).map((message) => message.info.id))

        // This executes population selection, the complete v1 graph validator AND its
        // current renderer. A generic historical decoder alone cannot satisfy this assertion.
        const policy = await readPolicyView(h.context, sid, h.owner.sessions.get(sid)!, h.config, h.logger)
        assert.equal(policy.basis.policyGraph.graph.records.length, 1)
        assert.equal(policy.basis.policyGraph.graph.records[0].kind, "legacy-compress")
        assert.deepEqual([...policy.snapshot.suppressedBlockIds], [])
        assert.equal(policy.basis.policyGraph.graph.records[0].anchorMessageId, id("reading"),
            "the physical control has a real logical anchor, as the exact readback does")
        const graph = structuredClone(policy.basis.policyGraph.graph)

        // Check the EXACT Native-read record, including its real provenance/integrity,
        // through pinned v1's writer and ordinary cold loader, not just an analogous record.
        const seed = oracle.factory.createSessionState()
        seed.sessionId = `${SID}_native`
        seed.agentName = "build"
        const envelope = oracle.persistence.snapshotPersistedSessionState(seed, undefined, logger)
        envelope.graph = graph
        const path = await save(oracle, seed.sessionId, envelope, v1Raw(seed.sessionId, false))
        const bytes = await readFile(path)
        const admitted = await cold(oracle, seed.sessionId, v1Raw(seed.sessionId, false))
        assert.deepEqual(admitted.state.outputAuthority, graph)
        const expected = render(oracle, admitted.state, admitted.config, v1Raw(seed.sessionId, false))
        assert.deepEqual([...expected.snapshot.suppressedBlockIds], [])
        assert.deepEqual(admitted.state.pendingUnrenderableBlockIds, [])
        assert.equal(expected.text.includes(SUMMARY), true)
        assert.deepEqual(await readFile(path), bytes)

        h.services.forget(sid)
        h.owner.sessions.clear()
        const f: PreRenderFacts = { ...initial, revision: view.revision }
        const commits = h.commits.length
        h.clearCalls()
        await h.services.prepareRestoreSelection(f)
        const selected = h.services.select(sid, { kind: "preparation", facts: f })
        assert.deepEqual([...selected.suppressed], [], "actual same-facts cold selection matches pinned v1's logical presence")
        assert.equal(h.commits.length, commits, "cold selection neither retires nor hides nor writes K8")
        assert.equal(h.owner.sessions.has(sid), false)
        // Part 2 reworded the unavailable-slot refusal: a missing slot is "not managing", not a lifecycle fault.
        assert.throws(() => h.services.getState(sid), /ICM is not managing this session now/)
        assert.equal(h.historyReads(), 1, "the product graph needs one whole-history read (a full raw read or the index cold build), not an extra proof/render read")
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

test("Legacy cold domain: v1 admits the certified logical graph and the real cold selector retains Core's product", { skip: v1OracleSkip() }, async (t) => {
    await coreLegacyDomain(({ shown, selected }) => {
        t.diagnostic(JSON.stringify({ corePresentedSummary: shown.rows.some((row) =>
            "text" in row.message && row.message.text === SUMMARY), icmPolicySuppressed: [...selected.suppressed] }))
    })
})

async function canonicalParity(t: { diagnostic(message: string): void }, controlAtTail = false) {
    await coreLegacyDomain(async (w) => {
        const { h, oracle, sid, graph } = w
        const before = JSON.stringify(h.core.drive.snapshot()), commits = h.commits.length
        const view = await h.core.domain.view(sid, { presented: false, bodies: true, boundary: model })
        const raw = await h.core.domain.bodies(sid, undefined, { presented: false })
        assert.equal(JSON.stringify(raw), w.rawBytes)
        assert.deepEqual(view.records, w.view.records)
        assert.deepEqual(view.population, w.view.population)
        const mapped = mapRows(sid, raw as unknown as StoredRow[], view.rows)

        // The same conversation has no separate v1 control row. Its certified
        // logical anchor is the real reading; the physical Core row stays untouched.
        const seed = oracle.factory.createSessionState()
        seed.sessionId = sid
        seed.agentName = "build"
        const envelope = oracle.persistence.snapshotPersistedSessionState(seed, undefined, logger)
        envelope.graph = graph
        const path = await save(oracle, sid, envelope, v1Raw(sid, false)), bytes = await readFile(path)
        const v1Messages = v1Raw(sid, false)
        assert.deepEqual(mapped.messages.map((message) => message.info.id), v1Messages.map((message) => message.info.id))
        const admitted = await cold(oracle, sid, v1Messages)
        assert.deepEqual(admitted.state.outputAuthority, graph)
        const expected = render(oracle, admitted.state, admitted.config, v1Messages)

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
        const policy = await readPolicyView(h.context, sid, h.owner.sessions.get(sid)!, h.config, h.logger)
        const block = graph.records[0]
        assert.ok("anchorMessageId" in block)
        const logical = block.anchorMessageId
        const summaryID = generateStableId("msg_icm_summary", logical)
        const icmProduct = policy.messages.find((message) => message.info.id === summaryID)
        assert.equal(icmProduct?.parts.find((part) => part.type === "text")?.text, SUMMARY,
            "ICM presents the exact same product body as Core")
        assert.deepEqual(policy.messages.map((message) => message.info.id === summaryID ? product.canonical : message.info.id),
            canonical.messages.map((message) => canonical.sources.get(message)?.row),
            "ICM's complete row order equals the qualified Core presentation, including a terminal control")
        const counter = { kind: "chars", count: (text: string) => text.length,
            countBatch: (texts: readonly string[]) => texts.reduce((sum, text) => sum + text.length, 0) }
        const valued = renderApplicationViews({ basis: policy.basis, counter,
            finished: { graph: policy.basis.policyGraph.graph, regions: policy.basis.policyGraph.regions,
                state: h.owner.sessions.get(sid)!.ownerState }, beforeInputs: [], afterInputs: [], effects: {} as any },
            h.owner.sessions.get(sid)!.policy!, h.config, h.logger)
        for (const messages of [valued.before, valued.after]) assert.deepEqual(messages.map((message) => message.info.id),
            canonical.messages.map((message) => canonical.sources.get(message)?.row),
            "application valuation uses the same physical carrier placement as Core and policy")
        const partition = applicationPartition(valued.before, { assistantMessageID: id("reading") as any }, valued.after)
        assert.equal(partition.preAnchorSummaryCarrierIds.has(product.canonical), !controlAtTail,
            "an existing product after the reading is growth even when its logical anchor is the reading")

        assert.deepEqual(await readFile(path), bytes)
        assert.deepEqual(await readFile(w.path), w.bytes)
        assert.equal(h.commits.length, commits)
        assert.equal(JSON.stringify(h.core.drive.snapshot()), before, "comparison cannot repair/hide/retire or rewrite Core facts")
        t.diagnostic(JSON.stringify({ product, model, population: view.population, hostPin: host.evidence.hostPin,
            v1Present, canonicalPresent }))
        assert.equal(canonicalPresent, v1Present,
             "CP-ctx-074 §2.6 canonical product-presence parity: v1 block 1 ↔ ctx_legacy_control_carrier")
    }, controlAtTail)
}

test("Legacy canonical parity: ICM's logical control anchor presents the same block and order as Core", { skip: v1OracleSkip() }, async (t) => {
    await canonicalParity(t)
})

test("Legacy canonical parity: a terminal Core control retains its product at the physical tail", { skip: v1OracleSkip() }, async (t) => {
    await canonicalParity(t, true)
})
