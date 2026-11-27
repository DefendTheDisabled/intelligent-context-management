/**
 * CP-ctx-066 T2 — extract-distill and prune NAME the step hold (P6(b)).
 *
 * Before P6(b), both tools answered a ref to an output still inside the step hold with "no matching
 * tool output" — false, since the output is in the conversation: the tool cache admits an output
 * only once its hold clears (`tool-cache.ts:100-102`), and the address map is built from that cache.
 * Each tool meets such a ref in two places, and each place has its own branch:
 *
 *   map miss     the ref has no `manageableIdMap` entry — the production shape, since admission
 *                reads the cache;
 *   cache miss   the ref is mapped but its output is not in the tool cache — the shape the
 *                production fixture creates, because it maps refs itself
 *                (`cp054-production-fixture.ts:125-131`).
 *
 * All four branches are pinned here, so removing any one of them fails this file (CP §8's mutation
 * check). The fixture is CP-ctx-058 L9-R's: two genuine steps on the anchor message, so the held
 * output's age comes from real `step-start` parts rather than from a fixture that never advanced.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { createDistillTool, createPruneTool } from "./kernel-tool-context.js"
import { identityReject, stepHeldReject } from "../lib/tools/manage-rejects.js"
import { message, productionFixture, text, toolPart } from "./cp054-production-fixture.js"

const HELD = "lateBBB"
const stepStart = (id: string) => ({ id, type: "step-start" })

/**
 * CP-ctx-058 L9-R's anchor message, `[step-start, earlyAA, step-start, lateBBB, execute-call]`:
 * `lateBBB` sits at step 2 == `currentStep`, age 0, so any hold of one step or more keeps it.
 */
function build(stepProtection: number) {
    const f = productionFixture({})
    f.config.contextAwareness.stepProtection = stepProtection
    const raw = f.raw.slice()
    const last = raw[raw.length - 1] as any
    const rebuilt = message(
        last.info.id,
        last.info.time.created,
        [stepStart("ss-1"), toolPart("earlyAA"), stepStart("ss-2"), toolPart(HELD), ...last.parts],
        "assistant",
    )
    for (const key of Object.keys(last.info)) (rebuilt.info as any)[key] = last.info[key]
    ;(rebuilt.info as any).tokens = {
        input: 10_000,
        output: 1,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    raw[raw.length - 1] = rebuilt
    f.raw = raw
    return f
}

type Fixture = ReturnType<typeof build>

/** The ref the fixture's `outputRef` mints for the held output, computed before it mints it. */
const heldRef = (f: Fixture): string => `${f.ref("execute-author")}-${HELD.slice(0, 6)}`

/**
 * The map-miss shape: message refs assigned, as the transform assigns them, and no map entry for
 * the held output, since the cache never admitted it. Returns the held ref and a ref whose fragment
 * names no output of the same message.
 */
async function unmapped(f: Fixture): Promise<{ held: string; none: string }> {
    f.ready()
    assignMessageRefs(f.state, f.raw)
    await f.own("body-author")
    const held = heldRef(f)
    assert.equal(f.state.currentStep, 2, "FIXTURE GUARD: two genuine steps advanced")
    assert.equal(
        f.state.toolParameters.has(HELD),
        false,
        "FIXTURE GUARD: the hold kept it out of the cache",
    )
    assert.equal(f.state.manageableIdMap.has(held), false, "FIXTURE GUARD: the map-miss branch")
    return { held, none: `${f.ref("execute-author")}-nomatch` }
}

const pruneRefs = (f: Fixture, ids: string[]): Promise<unknown> =>
    createPruneTool(f.context).execute({ ids } as any, f.callContext("body-author", "prune-call"))

const distillRefs = (f: Fixture, ids: string[]): Promise<unknown> =>
    createDistillTool(f.context).execute(
        { targets: ids.map((id) => ({ id, distillation: `REPLACEMENT ${id}` })) } as any,
        f.callContext("body-author", "distill-call"),
    )

/** Prune and, since CP-ctx-087 C7, extract-distill throw when no target validates; the error lists every per-ref reason. */
async function totalFailure(call: Promise<unknown>): Promise<string> {
    let failure = ""
    await assert.rejects(call, (error: any) => {
        failure = String(error?.message)
        return true
    })
    return failure
}

describe("CP-ctx-066 T2 — extract-distill and prune name the step hold", () => {
    it("CACHE MISS (the ref is mapped, its output uncached): prune names the hold", async () => {
        const f = build(4)
        const ref = heldRef(f)
        const failure = await totalFailure(f.body("prune", HELD))
        assert.equal(
            f.state.manageableIdMap.get(ref),
            HELD,
            "FIXTURE GUARD: the fixture mapped the ref itself",
        )
        assert.equal(
            f.state.toolParameters.has(HELD),
            false,
            "FIXTURE GUARD: and the hold kept its output uncached",
        )
        assert.equal(failure, `Prune failed for all targets:\nFailed: ${stepHeldReject(ref)}`)
        assert.equal(f.state.stagedOps.length, 0, "a refusal stages nothing")
    })

    it("CACHE MISS: extract-distill names the hold", async () => {
        const f = build(4)
        const ref = heldRef(f)
        const result = await totalFailure(f.body("extract-distill", HELD))
        assert.equal(
            f.state.manageableIdMap.get(ref),
            HELD,
            "FIXTURE GUARD: the fixture mapped the ref itself",
        )
        assert.equal(
            result,
            `Extract-distill failed for all targets:\nFailed: ${stepHeldReject(ref)}`,
        )
        assert.equal(f.state.stagedOps.length, 0, "a refusal stages nothing")
    })

    it("MAP MISS (no map entry, as in production): prune names the hold, while a fragment naming no output keeps its refusal", async () => {
        const f = build(4)
        const { held, none } = await unmapped(f)
        const failure = await totalFailure(pruneRefs(f, [held, none]))
        assert.equal(
            failure,
            [
                "Prune failed for all targets:",
                `Failed: ${stepHeldReject(held)}`,
                // NEGATIVE CONTROL: this ref names no live output, so "no matching tool output" is true.
                `Failed: ${identityReject(none)}`,
            ].join("\n"),
        )
    })

    it("MAP MISS: extract-distill names the hold, while a fragment naming no output keeps its refusal", async () => {
        const f = build(4)
        const { held, none } = await unmapped(f)
        const result = await totalFailure(distillRefs(f, [held, none]))
        assert.equal(
            result,
            [
                "Extract-distill failed for all targets:",
                `Failed: ${stepHeldReject(held)}`,
                `Failed: ${identityReject(none)}`,
            ].join("\n"),
        )
    })

    it("POSITIVE CONTROL: with step protection 0 the cache admits the same output, and each tool stages it", async () => {
        const pruned = build(0)
        await pruned.body("prune", HELD)
        assert.equal(pruned.state.toolParameters.has(HELD), true, "no hold: the cache admits it")
        assert.equal(pruned.state.stagedOps.length, 1, "and prune stages it")

        const distilled = build(0)
        const result = await distilled.body("extract-distill", HELD)
        assert.match(String(result), /^Queued extract-distill for 1 target\(s\):/)
    })

    it("DUPLICATE RAW IDENTITY: both tools still fail the whole call before their target loop", async () => {
        // No test pinned this for the body tools before CP-ctx-066. The step-held branches run in the
        // target loop, so this failure is what keeps a repeated call or message ID from reaching them.
        const inserts: Record<string, (f: Fixture) => any> = {
            "call ID": () =>
                message("dup-holder", 8, [{ ...toolPart("keepAA"), id: "p-keepAA-dup" }]),
            "message ID": () =>
                message("R2", 8, [text("r2-dup-text", "a second message under an existing ID")]),
        }
        for (const [shape, insert] of Object.entries(inserts)) {
            for (const tool of ["prune", "extract-distill"] as const) {
                const f = build(4)
                const extra = insert(f)
                ;(extra.info as any).sessionID = f.state.sessionId
                const raw = f.raw.slice()
                raw.splice(raw.length - 1, 0, extra)
                f.raw = raw
                f.ready()
                assignMessageRefs(f.state, f.raw)
                await f.own("body-author")
                const call =
                    tool === "prune" ? pruneRefs(f, [heldRef(f)]) : distillRefs(f, [heldRef(f)])
                await assert.rejects(
                    call,
                    /ambiguous raw identity in candidate materialization/,
                    `${tool} with a duplicate ${shape}`,
                )
                assert.equal(
                    f.state.stagedOps.length,
                    0,
                    `${tool} with a duplicate ${shape} stages nothing`,
                )
            }
        }
    })
})
