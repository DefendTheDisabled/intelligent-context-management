import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { applyDeclarations } from "./cp065-barrier-replica"
import { createTestSessionState } from "./ordinary-epoch-fixture"
import { deepCloneConfig, defaultConfig } from "../lib/config"
import { stripHallucinations } from "../lib/messages/utils"
import { applyManagement } from "../lib/messages/apply-management"
import {
    seedCurrentLegacyBlocks,
    seedCurrentOutputRepresentation,
} from "./output-authority-fixtures"
import { projectCandidateModelView } from "../lib/state/output-authority-candidate-render"
import {
    fixture as cp077Fixture,
    compress as cp077Compress,
    execute as cp077Execute,
    render as cp077Render,
    findTool as cp077Tool,
} from "./cp077-fixture"
import { harness as v2Services, request as v2Request } from "./host-v2-services-fixture"

/**
 * R47 retirement map: H is v1 host presentation/custody, M is the retained kernel.
 * The three replica units and five producer-component cases below remain, plus
 * one current Core-record replay case. None exercises a native v2 post-hook
 * barrier or a v2 declaration-callback surface.
 *
 * RETIRE_H: "ID text additions and tool-output tags survive; stale declarations do not authorize a later plugin"
 * insertMessageIdContext/assignMessageRefs were v1 host writers, deliberately deleted.
 * Label replacements: host-v2-m1c's "T-LAB: numbered types, background/incomplete consume ordinals but no label"
 * and "T-LAB: last local completed, error/running/aborted last suppress; hosted fallback and structured output"
 * exercise Core ordinals/plan (with present in the numbered-types case).
 * Its "T-LAB: strip grammar exactly matches v1, with no preceding separator removal"
 * discriminates source cleaning. host-v2-a1-export's "A1 independent packet validates all compiled cases and catches confusable expectation errors"
 * checks the published label/strip packet via fakeRun -> runContracts -> C0 domain/present/plan;
 * real-loader convert steps are explicitly outside fakeRun, not proved by this file.
 *
 * RETIRE_H: "request engine declares actual part IDs (not callIDs), region products and tags, but no request-only message"
 * Historical tool/region replacement and declaration were removed from applyRequestPresentation;
 * it now appends ALLOW tails only. request-presentation's "appends messages in plan order and returns the same array object"
 * and "touches nothing and says nothing on an empty plan" test that exact applier,
 * including unchanged history/identity. Record replacement is instead exercised by
 * host-v2-records' "T-PV-1 raw view equals Core, raw inputs survive replacement; cold staging part ID is not call ID"
 * (domain.commit -> readPolicyView/equality -> domain.bodies -> Core present).
 * host-v2-native-driver-repair's "Native repair: actual converted Core-labelled callback reaches the floor without weakening raw source admission"
 * drives C0 present -> pinned host conversion/identity -> production accounting/floor
 * -> Core commit, checks the actual region replacement and unchanged raw callback,
 * and rejects confusable raw-source evidence. These are component witnesses.
 *
 * RETIRE_H: "fresh and reapplied REAL overflow stubs survive, and later undeclared plugin changes undo TO ICM's stub"
 * applyOverflowProtection's v1 in-place writer/declaration route was deliberately removed;
 * current floor recovery publishes records, not declarations for request-array mutations.
 * The current case below, "actual floor products replay the recovery stub on warm and cold Core reads without rewriting raw rows",
 * drives the existing services fixture -> production project/floor -> Core commit
 * -> repeated/cold bodies reads -> Core present; a same-row wrong-call target must
 * reject without publishing records. It checks the actual committed stub, not a
 * fixture stub. host-v2-post-floor's "post-floor complete allow suffix: real accept, same row and retry"
 * and its refuse counterpart separately check notice suffix/retry delivery, NOT
 * recovery-stub equality. Its
 * "post-floor proof refuses same-amount foreign author or substituted record IDs"
 * is the confusable acceptance-proof negative. The records/callback cases above
 * independently check raw preservation, not a later-plugin restoration barrier.
 *
 * The stale/later-plugin restoration clauses belonged to the old host barrier.
 * Any corresponding v2 post-hook co-tenant protection belongs to Core's hook chain:
 * immutable stored rows alone do NOT prove it, and the historical replica below
 * does not qualify it. No such native acceptance is claimed by these replacements.
 */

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

describe("CP065 historical v1 H8 barrier replica — authority, ownership and order (unit only)", () => {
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

describe("R47 current Core-record component — recovery presentation, not a co-tenant barrier", () => {
    it("actual floor products replay the recovery stub on warm and cold Core reads without rewriting raw rows", async () => {
        const h = await v2Services()
        try {
            const first = await h.prepare()
            const entry = h.owner.sessions.get(SESSION)!
            const current = {
                ...first,
                revision: entry.accounting!.expectedRevision,
                capacity: { ...first.capacity, input: 13_000, ceiling: 968_000 },
            }
            await h.services.preRender(current)
            const event = h.event("declarations_retirement_floor")
            const projection = await h.services.accounting.project({
                ...current,
                assistantMessageID: event.assistantMessageID!,
                attempt: 0,
                request: v2Request(event.messages),
                sources: h.sources(event),
            })
            assert.equal(
                projection.overTrigger,
                true,
                "the production projection must require recovery",
            )
            const offered = await h.services.accounting.floor({
                sessionID: SESSION,
                revision: current.revision,
                projected: projection.figure,
                tailSeq: 3,
                mode: "prepare",
            })
            assert.ok(offered.commit, "the production floor must offer actual records")
            const batch = offered.commit
            const replacement = batch.records.find(
                (record) => record.kind === "replace" && record.field === "tool.output",
            )
            assert.ok(replacement?.kind === "replace" && replacement.field === "tool.output")
            assert.equal(replacement.recoverable, true)
            const raw = structuredClone(
                await h.context.bodies(SESSION, undefined, { presented: false }),
            )
            const before = await h.context.view(SESSION, { presented: false })
            const rejected = await h.context.commit(SESSION, {
                ...batch,
                author: { kind: "preparation" },
                records: batch.records.map((record) =>
                    record === replacement
                        ? {
                              ...replacement,
                              target: { ...replacement.target, callID: "confusable_missing_call" },
                          }
                        : record,
                ),
            })
            assert.ok(!rejected.ok, "a real row cannot lend authority to a different call")
            assert.ok(
                rejected.rejected.some(
                    (item) => item.code === "unknown-target" && item.record === replacement.id,
                ),
                "the rejection must concern the changed call, not an unrelated schema failure",
            )
            assert.deepEqual(await h.context.view(SESSION, { presented: false }), before)
            // Core's floor caller supplies this author; a FloorBatch deliberately omits it.
            const accepted = await h.context.commit(SESSION, {
                ...batch,
                author: { kind: "preparation" },
            })
            assert.equal(accepted.ok, true, "actual Core validation, not a scripted acceptance")
            const options = { presented: true, boundary: current.model } as const
            const shown = await h.context.bodies(SESSION, undefined, options)
            const owner = shown.find((row) => row.id === replacement.target.messageID)
            assert.ok(owner?.type === "assistant")
            const target = owner.content.find(
                (item) => item.type === "tool" && item.id === replacement.target.callID,
            )
            assert.ok(target?.type === "tool" && target.state.status === "completed")
            assert.deepEqual(target.state.content, [{ type: "text", text: replacement.value }])
            assert.notDeepEqual(shown, raw, "the accepted record must actually change presentation")
            assert.deepEqual(await h.context.bodies(SESSION, undefined, options), shown)
            const cold = createFake([], {
                sessionID: SESSION,
                snapshot: structuredClone(h.core.drive.snapshot()),
            })
            assert.deepEqual(await cold.domain.bodies(SESSION, undefined, options), shown)
            assert.deepEqual(await h.context.bodies(SESSION, undefined, { presented: false }), raw)
            assert.deepEqual(
                await cold.domain.bodies(SESSION, undefined, { presented: false }),
                raw,
            )
        } finally {
            await h.close()
        }
    })
})

describe("CP065 retained-kernel components — producer declarations checked against the historical H8 replica", () => {
    it("CP077 applied authoring-input edits declare each edited part under refusal", async () => {
        const f = cp077Fixture()
        await cp077Compress(f)
        await cp077Execute(f)
        const { ids, declare } = declarationSet()
        const presented = cp077Render(f, f.raw, declare)
        assert.ok(ids.has("p-compress-call"))
        assert.deepEqual(applyDeclarations(f.raw, presented, ids), presented)
        ids.delete("p-compress-call")
        assert.deepEqual(
            cp077Tool(applyDeclarations(f.raw, presented, ids) as any[], "compress-call").state
                .input,
            cp077Tool(f.raw, "compress-call").state.input,
        )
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
