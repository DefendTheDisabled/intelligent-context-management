/**
 * CP-ctx-082 §4.2 / §6.1 line parity — C1 is INERT on native v2 histories.
 *
 * On the v1 line an ICM receipt is a stored user row whose every part is `ignored`, so C1's walk
 * has rows to pass over. On this line no such row reaches compress: ICM's operator notifications
 * go to `output.notices.report` (`lib/host/v2/activation-services.ts:190-197`), no part the source
 * adapter presents carries `ignored` (`lib/host/v2/evidence.ts::mapRow`), and the Core v1 importer
 * turns an ignored-only v1 user row into an empty synthetic row (acf-main-v2
 * `packages/core/src/database/v1-migration.bun.ts:539-551`), which `mapRow` presents as one
 * non-ignored synthetic text part — an admitted boundary.
 *
 * These tests read native rows through the same adapter the policy view uses: Core's own contract
 * corpus (`fixtureRows`, decoded by Core's schema) and a history whose rows `decodeRow` certifies
 * as Core rows. Message refs follow the policy view's rule (`host/v2/policy-view.ts:669-676`: a
 * row's ordinal is its ref). A POSITIVE CONTROL inserts one v1-shaped receipt from the real
 * producer into the same harness and shows C1 firing, so "zero normalizations" is a measurement,
 * not an instrument that cannot see.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { decodeRow, fixtureRows } from "../.c0/packages/core/test/acf/context/suite"
import { mapRow, mapRows, type StoredRow } from "../lib/host/v2/evidence"
import type { CoreViewRow } from "../lib/host/v2/records/types"
import { formatMessageRef } from "../lib/ref-grammar"
import { sendIgnoredMessage } from "../lib/ui/notification"
import { createSessionState } from "../lib/state/state"
import { isStoredOnlyUserRow } from "../lib/messages/utils"
import { buildSearchContext, HiddenOnlyIntervalError, resolveBoundaryIds } from "../lib/tools/compress-utils"
import { createCompressTool } from "./kernel-tool-context"
import { createTestSessionState } from "./ordinary-epoch-fixture"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture"
import type { WithParts } from "../lib/state"

const SESSION = "ses_cp082_native"
const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

/** The policy view's ref rule: every labelled row's ordinal is its `msgNNNN`. */
function seedRefsFromOrdinals(state: any, messages: readonly WithParts[], ordinals: readonly number[]): void {
    state.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    messages.forEach((message, n) => {
        const ref = formatMessageRef(ordinals[n])
        state.messageRefs.byRawId.set(message.info.id, ref)
        state.messageRefs.byRef.set(ref, message.info.id)
        state.messageRefs.nextRef = Math.max(state.messageRefs.nextRef, ordinals[n] + 1)
    })
}

/** C1's agent-facing result sentence (CP §3). */
const NOT_SHOWN = /not shown to you \(such as an ICM receipt\)/
/** C1's interval-only refusal (CP §3, Revision 3). */
const HIDDEN_ONLY = /they are hidden records, such as ICM receipts/
/** Today's ordering refusal, which C1 checks on the named rows before any walk. */
const ORDERING = /appears after endId .* in the conversation\. Start must come before end\./

/**
 * Every ordered pair of refs through the resolver; count what C1 did. Each refusal is classed
 * (hidden-only, ordering, other), so a refusal the detectors do not recognize cannot hide.
 */
function resolveAllPairs(state: any, messages: WithParts[]) {
    const search = buildSearchContext(state, messages)
    const refs = [...state.messageRefs.byRef.keys()]
    const tally = {
        pairs: 0,
        resolved: 0,
        refused: 0,
        normalizations: 0,
        hiddenOnlyRefusals: 0,
        orderingRefusals: 0,
        otherRefusals: 0,
    }
    for (const startId of refs) {
        for (const endId of refs) {
            tally.pairs++
            try {
                const resolved = resolveBoundaryIds(search, state, startId, endId)
                tally.resolved++
                tally.normalizations += resolved.normalized.length
            } catch (error) {
                tally.refused++
                const message = (error as Error).message
                if (error instanceof HiddenOnlyIntervalError && HIDDEN_ONLY.test(message)) tally.hiddenOnlyRefusals++
                else if (ORDERING.test(message)) tally.orderingRefusals++
                else tally.otherRefusals++
            }
        }
    }
    return tally
}

const assertNoIgnoredParts = (message: WithParts, label: string): void => {
    for (const part of message.parts as any[]) {
        assert.notEqual(part.ignored, true, `${label}: native adapter presented an ignored part`)
    }
    assert.equal(isStoredOnlyUserRow(message), false, `${label}: native row classified stored-only`)
}

// --- a native history every row of which Core's schema decodes -------------------------------

const tool = (id: string, name = "read") => ({
    type: "tool",
    id,
    name,
    state: { status: "completed", input: { filePath: `${id}.txt` }, content: [{ type: "text", text: `out ${id}` }] },
    time: { created: 2, completed: 3 },
})
const assistantRow = (id: string, created: number, content: object[]) => ({
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "model" },
    content,
    time: { created, completed: created + 1 },
})
/** Mirrors the importer's converted row for an ignored-only v1 user message. */
const importedReceiptRow = (id: string, created: number) => ({ id, type: "synthetic", text: "", time: { created } })

function nativeHistory() {
    const encoded = [
        { id: "msg_goal", type: "user", text: "goal", time: { created: 1 } },
        assistantRow("msg_a1", 2, [{ type: "text", text: "reading" }, tool("call_read01")]),
        importedReceiptRow("msg_imported_receipt", 4),
        assistantRow("msg_a2", 5, [{ type: "text", text: "after the imported receipt" }]),
        { id: "msg_notice", type: "synthetic", text: "Notice", time: { created: 7 } },
        { id: "msg_empty_user", type: "user", text: "", time: { created: 8 } },
        assistantRow("msg_a3", 9, [tool("call_edit01", "edit"), { type: "text", text: "done" }]),
        importedReceiptRow("msg_imported_receipt_2", 11),
        importedReceiptRow("msg_imported_receipt_3", 12),
        assistantRow("msg_a4", 13, [{ type: "text", text: "last" }]),
        { id: "msg_next", type: "user", text: "next", time: { created: 15 } },
    ]
    // Core's own schema roundtrip: each row is a valid stored Core row, not a hand-built guess.
    const rows = encoded.map((row) => decodeRow(row) as unknown as StoredRow)
    const view: CoreViewRow[] = rows.map((row, n) => ({
        seq: n + 1,
        id: row.id as CoreViewRow["id"],
        type: row.type as CoreViewRow["type"],
        keepOnly: false,
        ordinal: n,
    }))
    const mapped = mapRows(SESSION, rows, view, [], { seal: false })
    return { rows, mapped, ordinals: view.map((row) => row.ordinal!) }
}

describe("CP-ctx-082 §4.2 — C1 is inert on native v2 histories", () => {
    it("Core's own contract corpus: no row the source adapter maps is stored-only", () => {
        const counts: Record<string, number> = {}
        let mappedUserRows = 0
        for (const row of fixtureRows()) {
            const message = mapRow(SESSION, row.message as unknown as StoredRow)
            if (!message) continue
            counts[row.message.type] = (counts[row.message.type] ?? 0) + 1
            if (message.info.role === "user") mappedUserRows++
            assertNoIgnoredParts(message, `${row.message.id} (${row.message.type})`)
        }
        // Coverage guard: the corpus exercises every user-producing branch of mapRow.
        for (const type of ["user", "synthetic", "skill", "location-switched", "compaction", "assistant"]) {
            assert.ok((counts[type] ?? 0) > 0, `FIXTURE GUARD: Core's corpus has a mapped ${type} row`)
        }
        assert.ok(mappedUserRows > 0)
    })

    it("an imported ignored-only v1 row is one non-ignored synthetic text part, and admitted", () => {
        const { mapped } = nativeHistory()
        const converted = mapped.messages.find((message) => message.info.id === "msg_imported_receipt")
        assert.ok(converted, "FIXTURE GUARD: the converted row maps to a message")
        assert.equal(converted.info.role, "user")
        assert.equal(converted.parts.length, 1)
        const [part] = converted.parts as any[]
        assert.equal(part.type, "text")
        assert.equal(part.text, "")
        assert.equal(part.synthetic, true)
        assert.equal(part.ignored, undefined)
        assert.equal(isStoredOnlyUserRow(converted), false)
    })

    it("every ordered boundary pair over a native history: zero normalizations", (t) => {
        const { mapped, ordinals } = nativeHistory()
        for (const message of mapped.messages) assertNoIgnoredParts(message, message.info.id)
        const state: any = createSessionState()
        state.sessionId = SESSION
        seedRefsFromOrdinals(state, mapped.messages, ordinals)
        const tally = resolveAllPairs(state, mapped.messages)
        t.diagnostic(JSON.stringify(tally))
        assert.equal(tally.pairs, mapped.messages.length ** 2)
        assert.equal(tally.normalizations, 0)
        assert.equal(tally.hiddenOnlyRefusals, 0)
        // Every refusal is an ordering inversion: every native row is an admitted boundary.
        const n = mapped.messages.length
        assert.equal(tally.resolved, (n * (n + 1)) / 2)
        assert.equal(tally.refused, (n * (n - 1)) / 2)
        assert.equal(tally.orderingRefusals, tally.refused)
        assert.equal(tally.otherRefusals, 0)
    })

    it("POSITIVE CONTROL: the same harness sees C1 fire on one v1-shaped receipt", async (t) => {
        let request: any = null
        await sendIgnoredMessage(
            { session: { prompt: async (value: any) => void (request = value) } },
            SESSION,
            "▣ ICM | Compress queued — 1 message(s) planned for summary replacement.",
            { agent: "build", providerId: "test", modelId: "model" },
            noopLogger,
        )
        const { mapped, ordinals } = nativeHistory()
        const receipt: WithParts = {
            info: { ...mapped.messages[0].info, id: "msg_v1_receipt" } as any,
            parts: [{ ...request.body.parts[0], id: "msg_v1_receipt_p", messageID: "msg_v1_receipt", sessionID: SESSION }],
        }
        assert.ok(isStoredOnlyUserRow(receipt), "FIXTURE GUARD: the real producer's part is stored-only")
        // Insert after msg_a2 (index 3); give it the next ordinal so refs stay unique.
        const messages = [...mapped.messages.slice(0, 4), receipt, ...mapped.messages.slice(4)]
        const withOrdinals = [...ordinals.slice(0, 4), ordinals.length, ...ordinals.slice(4)]
        const state: any = createSessionState()
        state.sessionId = SESSION
        seedRefsFromOrdinals(state, messages, withOrdinals)
        const tally = resolveAllPairs(state, messages)
        t.diagnostic(JSON.stringify(tally))
        // Derived by hand under CP Revision 3. Twelve rows, the receipt R at raw index 4 between two
        // admitted rows, no blocks. The 11 × 11 pairs without R behave as on a native history: 66
        // resolved, 55 ordering refusals. R as start: R..R is the interval-only refusal (1); an end
        // before R is an ordering refusal on the named rows (4); an end after R normalizes to index 5
        // (7). R as end: a later start is an ordering refusal (7); an earlier start normalizes to
        // index 3 (4). So 77 resolved with 11 normalizations, and 67 refused: 66 ordering, 1 hidden-only.
        assert.deepEqual(tally, {
            pairs: 144,
            resolved: 77,
            refused: 67,
            normalizations: 11,
            hiddenOnlyRefusals: 1,
            orderingRefusals: 66,
            otherRefusals: 0,
        })
    })

    it("the real compress tool stages a native range from the converted row with no normalization", async () => {
        const { mapped, ordinals } = nativeHistory()
        const state: any = createTestSessionState()
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 800
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.contextAwareness.lastUsagePct = 80
        state.contextAwareness.usableCapacity = 1_000
        state.modelContextLimit = 1_000
        state.modelInputLimit = 1_000
        seedRefsFromOrdinals(state, mapped.messages, ordinals)
        const infos: string[] = []
        const logger: any = {
            info(message: string) {
                infos.push(message)
            },
            debug() {},
            warn() {},
            error() {},
            forSession() {
                return logger
            },
        }
        const compress = createCompressTool({
            client: {
                session: { messages: async () => ({ data: mapped.messages }), prompt: async () => {} },
                tui: { showToast: async () => {} },
            },
            config: {
                manageNotification: "detailed",
                manageNotificationType: "chat",
                protectedFilePatterns: [],
                protectedUserMessages: true,
                ...LEGACY_MANAGED_PROTECTION,
                compactionAuto: false,
                contextAwareness: { enabled: true, stepProtection: 0, promotion: { enabled: true } },
                tools: {
                    settings: { protectedTools: [] },
                    distill: { permission: "allow", showDistillation: false },
                    compress: { permission: "allow", showCompression: false, protectedTools: [] },
                    prune: { permission: "allow" },
                },
                stepProtection: { enabled: false, steps: 4 },
                commands: { enabled: true, protectedTools: [] },
            },
            workingDirectory: "",
            logger,
            getState: () => state,
        } as any) as any
        const startId = state.messageRefs.byRawId.get("msg_imported_receipt")
        const endId = state.messageRefs.byRawId.get("msg_a2")
        const result: string = await compress.execute(
            { topic: "Native range", content: { startId, endId, summary: "short summary" } },
            { sessionID: null as any, messageID: "", ask: async () => {} },
        )
        const firstLine = result.split("\n")[0]
        assert.match(firstLine, new RegExp(`^Queued compress for message range ${startId} to ${endId}: `))
        assert.doesNotMatch(result, NOT_SHOWN)
        assert.ok(!infos.includes("Compress boundary normalized past stored-only rows"))
        assert.equal(state.stagedOps.length, 1)
    })
})
