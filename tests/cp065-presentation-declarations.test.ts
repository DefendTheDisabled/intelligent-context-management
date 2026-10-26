import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { applyDeclarations } from "./cp065-barrier-replica"
import { createTestSessionState } from "./ordinary-epoch-fixture"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { assignMessageRefs, insertMessageIdContext } from "../lib/message-ids"
import { applyRequestPresentation } from "../lib/messages/request-presentation"
import { stripHallucinations } from "../lib/messages/utils"
import { applyManagement } from "../lib/messages/apply-management"
import {
    seedCurrentLegacyBlocks,
    seedCurrentOutputRepresentation,
} from "./output-authority-fixtures"
import { projectCandidateModelView } from "../lib/state/output-authority-candidate-render"
import { applyOverflowProtection } from "../lib/messages/overflow-protection"
import { fixture as cp077Fixture, compress as cp077Compress, execute as cp077Execute, render as cp077Render, findTool as cp077Tool } from "./cp077-fixture"

const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
const message = (id: string, parts: any[] = [{ id: `p_${id}`, type: "text", text: id }]): any => ({
    info: {
        id,
        role: "user",
        sessionID: "ses_h8",
        agent: "test",
        model: { providerID: "unknown-provider", modelID: "unknown-model" },
        time: { created: 1 },
    },
    parts,
})
const tool = (id = "tp", callID = "call", name = "bash"): any => ({
    id,
    type: "tool",
    callID,
    tool: name,
    state: { status: "completed", input: { nested: { data: "input" } }, output: "original output" },
})
const assistant = (id = "a", parts = [tool()]): any => ({
    info: { ...message(id).info, role: "assistant" },
    parts,
})
const declarationSet = () => {
    const ids = new Set<string>()
    return { ids, declare: (values: string[]) => values.forEach((value) => ids.add(value)) }
}

describe("CP065 H8 — apply-declarations replica discriminates authority, ownership and order", () => {
    it("accepts declared additions/change/removal but restores confusable undeclared edits of every representation field", () => {
        const certified = [
            message("m1", [tool(), { id: "t1", type: "text", text: "original" }]),
            message("m2"),
        ]
        for (const location of ["front", "middle", "tail"]) {
            const plugin = structuredClone(certified)
            const added = message(`new_${location}`)
            plugin.splice(location === "front" ? 0 : location === "middle" ? 1 : 2, 0, added)
            assert.deepEqual(applyDeclarations(certified, plugin, new Set()), certified)
            assert.deepEqual(applyDeclarations(certified, plugin, new Set([added.info.id])), plugin)
        }
        for (const edit of [
            (m: any[]) => {
                m[0].info.unknownFutureField = { nested: "new" }
            },
            (m: any[]) => {
                m[0].parts[0].state.input.nested.data = "changed input"
            },
            (m: any[]) => {
                m[0].parts[0].state.output = "changed output"
            },
            (m: any[]) => {
                m[0].parts[1].synthetic = true
            },
            (m: any[]) => {
                m[0].parts[1].ignored = true
            },
            (m: any[]) => {
                m[0].parts[1].text = "changed text"
            },
            (m: any[]) => {
                m[0].parts.splice(1, 1)
            },
            (m: any[]) => {
                m.splice(1, 1)
            },
        ]) {
            const plugin = structuredClone(certified)
            edit(plugin)
            assert.deepEqual(applyDeclarations(certified, plugin, new Set()), certified)
            assert.deepEqual(applyDeclarations(certified, plugin, new Set(["m1", "m2"])), plugin)
        }
    })
    it("refuses reordered/duplicated messages and parts and restores moved parts to their certified owner even when declared", () => {
        const certified = [
            message("m1", [
                { id: "p1", type: "text", text: "1" },
                { id: "p2", type: "text", text: "2" },
            ]),
            message("m2"),
        ]
        const all = new Set(["m1", "m2", "p1", "p2", "p_m2"])
        const reordered = structuredClone(certified).reverse()
        reordered.find((m) => m.info.id === "m1")!.parts.reverse()
        assert.deepEqual(applyDeclarations(certified, reordered, all), certified)
        const duplicateMessage = [...structuredClone(certified), structuredClone(certified[0])]
        assert.deepEqual(applyDeclarations(certified, duplicateMessage, all), certified)
        const duplicatePart = structuredClone(certified)
        duplicatePart[0].parts.push(structuredClone(duplicatePart[0].parts[0]))
        assert.deepEqual(applyDeclarations(certified, duplicatePart, all), certified)
        const moved = structuredClone(certified)
        moved[1].parts.push(moved[0].parts.shift())
        assert.deepEqual(applyDeclarations(certified, moved, all), certified)
        const added = structuredClone(certified)
        added.push(message("new", [added[0].parts.shift()]))
        const next = applyDeclarations(certified, added, new Set([...all, "new"]))
        assert.deepEqual(next[0], certified[0])
        assert.deepEqual(next[2].parts, [], "certified part cannot move into a declared addition")
    })
    it("detaches accepted plugin content and anchors additions after surviving certified predecessors", () => {
        const certified = [message("m1"), message("m2"), message("m3")]
        const plugin = [
            structuredClone(certified[0]),
            structuredClone(certified[1]),
            message("new"),
            structuredClone(certified[2]),
        ]
        const next = applyDeclarations(
            certified,
            plugin.filter((m) => m.info.id !== "m2"),
            new Set(["new", "m2"]),
        )
        assert.deepEqual(
            next.map((m) => m.info.id),
            ["m1", "new", "m3"],
        )
        plugin[2].parts[0].text = "late mutation"
        assert.equal(next[1].parts[0].text, "new")
    })
})

describe("CP065 H8 — REAL ICM producers declare their derived presentation, never carriers", () => {
    it("CP077 applied authoring-input edits declare each edited part under refusal", async () => {
        const f = cp077Fixture()
        await cp077Compress(f)
        await cp077Execute(f)
        const { ids, declare } = declarationSet()
        const presented = cp077Render(f, f.raw, declare)
        assert.ok(ids.has("p-compress-call"))
        assert.deepEqual(applyDeclarations(f.raw, presented, ids), presented)
        ids.delete("p-compress-call")
        assert.deepEqual(cp077Tool(applyDeclarations(f.raw, presented, ids) as any[], "compress-call").state.input,
            cp077Tool(f.raw, "compress-call").state.input)
    })
    it("ID text additions and tool-output tags survive; stale declarations do not authorize a later plugin", () => {
        const state = createTestSessionState()
        const config = deepCloneConfig(defaultConfig)
        const certified = [message("u"), assistant()]
        const presented = structuredClone(certified)
        const { ids, declare } = declarationSet()
        assignMessageRefs(state, presented)
        insertMessageIdContext(state, config, logger, presented, declare)
        assert.ok(ids.has("tp"))
        assert.ok([...ids].some((id) => id.startsWith("prt_icm_text")))
        assert.deepEqual(applyDeclarations(certified, presented, ids), presented)
        assert.deepEqual(applyDeclarations(certified, presented, new Set()), certified)
        const earlier = structuredClone(certified)
        earlier[1].parts[0].state.output = "UNDECLARED earlier-plugin corruption"
        const restored: any = applyDeclarations(certified, earlier, new Set())
        insertMessageIdContext(state, config, logger, restored, declare)
        assert.ok(!restored[1].parts[0].state.output.includes("corruption"))
    })
    it("request engine declares actual part IDs (not callIDs), region products and tags, but no request-only message", () => {
        const certified = [assistant(), message("callback")]
        const presented = structuredClone(certified)
        const { ids, declare } = declarationSet()
        applyRequestPresentation(
            presented,
            {
                operations: [
                    {
                        kind: "replace-tool-output",
                        callID: "call",
                        text: "[ICM withheld output]",
                        reason: "overflow-withheld",
                    },
                    {
                        kind: "replace-async-region-part-text",
                        messageId: "callback",
                        partId: "p_callback",
                        text: "[distilled callback]",
                        reason: "overflow-withheld",
                    },
                    { kind: "append-message", message: message("u1_carrier"), reason: "phase" },
                ],
            },
            logger,
            declare,
        )
        assert.deepEqual([...ids].sort(), ["p_callback", "tp"])
        assert.equal(ids.has("call"), false)
        assert.deepEqual(applyDeclarations(certified, presented, ids), presented.slice(0, 2))
        assert.deepEqual(applyDeclarations(certified, presented, new Set()), certified)
    })
    it("real compression removes the newest supplied message and declares the summary that replaces it", () => {
        const state = createTestSessionState()
        const config = deepCloneConfig(defaultConfig)
        const certified = [message("u"), assistant("newest")]
        seedCurrentLegacyBlocks(
            state,
            [{ blockId: 1, anchorMessageId: "newest", summary: "Summary of completed work. (b1)" }],
            ["newest"],
        )
        const presented = structuredClone(certified)
        const { ids, declare } = declarationSet()
        applyManagement(state, logger, config, presented, {}, declare)
        assert.equal(
            presented.some((m) => m.info.id === "newest"),
            false,
            "premise: actual newest omission",
        )
        assert.ok(
            presented.some((m) => m.info.id.startsWith("msg_icm_summary")),
            "premise: actual replacement",
        )
        assert.ok(ids.has("newest"))
        assert.deepEqual(applyDeclarations(certified, presented, ids), presented)
        assert.deepEqual(applyDeclarations(certified, presented, new Set()), certified)
        const later = structuredClone(presented)
        later.splice(1, 0, message("later_undeclared"))
        assert.deepEqual(applyDeclarations(presented, later, new Set()), presented)
    })
    it("real canonical prune/distill/input-scrub and part removal products survive with their emitted declarations", () => {
        for (const [name, replacement] of [
            ["bash", undefined],
            ["read", "distilled body"],
            ["question", undefined],
            ["edit", undefined],
            ["write", undefined],
        ] as const) {
            const state = createTestSessionState()
            const config = deepCloneConfig(defaultConfig)
            const certified = [message("u"), assistant("a", [tool("tp", "call", name)])]
            if (name === "question")
                certified[1].parts[0].state.input.questions = [
                    { question: "Load-bearing input to scrub." },
                ]
            seedCurrentOutputRepresentation(state, { callId: "call", replacement })
            const presented = structuredClone(certified)
            const { ids, declare } = declarationSet()
            applyManagement(state, logger, config, presented, {}, declare)
            assert.notDeepEqual(presented, certified, `premise: ${name} actual canonical mutation`)
            assert.ok(ids.has("tp") || ids.has("a"), name)
            assert.deepEqual(applyDeclarations(certified, presented, ids), presented, name)
            assert.deepEqual(applyDeclarations(certified, presented, new Set()), certified, name)
        }
    })
    it("canonical table removals declare part or whole owner only AFTER identity checks", () => {
        const certified = [assistant("a", [tool(), { id: "sibling", type: "text", text: "keep" }])]
        for (const entry of [
            { kind: "journal-part-removed" },
            { kind: "external-bodyless", reason: "compressed-parent" },
        ]) {
            const { ids, declare } = declarationSet()
            const table: any = new Map([
                [
                    "call",
                    { ...entry, address: { callID: "call", partId: "tp", parentMessageId: "a" } },
                ],
            ])
            const presented: any = projectCandidateModelView(certified, table, undefined, declare)
            assert.deepEqual(applyDeclarations(certified, presented, ids), presented)
            assert.deepEqual(applyDeclarations(certified, presented, new Set()), certified)
            const wrong: any = new Map([
                [
                    "call",
                    {
                        ...entry,
                        address: { callID: "call", partId: "wrong", parentMessageId: "a" },
                    },
                ],
            ])
            ids.clear()
            assert.throws(
                () => projectCandidateModelView(certified, wrong, undefined, declare),
                /ProjectionIdentityMismatch/,
            )
            assert.equal(ids.size, 0)
        }
    })
    it("fresh and reapplied REAL overflow stubs survive, and later undeclared plugin changes undo TO ICM's stub", () => {
        const state = createTestSessionState()
        const config = deepCloneConfig(defaultConfig)
        state.requestContext = { requestOnly: "refuse" }
        state.modelContextLimit = 20_000
        state.contextAwareness.usableCapacity = 18_000
        state.contextAwareness.lastTokenCount = 19_000
        state.contextAwareness.lastTokenCountProvenance = "measured"
        state.contextAwareness.lastUsagePct = 95
        const certified = [
            message("u"),
            assistant("a", [
                {
                    ...tool(),
                    state: { ...tool().state, output: "reproducible build output ".repeat(10_000) },
                },
            ]),
        ]
        const presented = structuredClone(certified)
        const { ids, declare } = declarationSet()
        const result = applyOverflowProtection(
            state,
            logger,
            config,
            presented,
            new Set(),
            undefined,
            undefined,
            declare,
        )
        assert.ok(result.withheldCount > 0, "premise: real withholding")
        assert.ok(ids.has("tp"))
        assert.deepEqual(applyDeclarations(certified, presented, ids), presented)
        const later = structuredClone(presented)
        later[1].parts[0].state.output = "later plugin changed the stub"
        assert.deepEqual(applyDeclarations(presented, later, new Set()), presented)
        const replay = structuredClone(certified)
        ids.clear()
        applyOverflowProtection(
            state,
            logger,
            config,
            replay,
            new Set(),
            undefined,
            undefined,
            declare,
        )
        assert.ok(ids.has("tp"), "reapplication also declares")
        assert.deepEqual(applyDeclarations(certified, replay, ids), replay)
    })
    it("deterministic hallucinated-tag stripping declares only changed parts, including authored/user text", () => {
        const certified = [
            message("u", [{ id: "p_u", type: "text", text: "text\n<icm-id>msg9999</icm-id>" }]),
            assistant(),
        ]
        const presented = structuredClone(certified)
        const { ids, declare } = declarationSet()
        stripHallucinations(presented, declare)
        assert.deepEqual([...ids], ["p_u"])
        assert.deepEqual(applyDeclarations(certified, presented, ids), presented)
        assert.deepEqual(applyDeclarations(certified, presented, new Set()), certified)
    })
})
