/**
 * CP-ctx-067 Part A review S1 — synchronous re-refinement across an in-phase application.
 *
 * THE HOLE THIS PINS. A raw synchronous output is admitted to `manageableIdMap` at phase entry,
 * extract-distilled, and the queue applied while usage stays above the capacity-threshold, so the
 * phase stays open. The output's active form is now `journal-body`, but its address is still in
 * the map — correctly, since addresses are stable within a phase. Before the fix neither
 * synchronous body tool asked `reRefinementGrantRequired` after materializing the active form, so
 * with `protectedDistilledOutputs: true` a second extract-distill or a prune staged and applied
 * without any grant. The region paths already asked it.
 *
 * Every case drives the PUBLIC tools (extract-distill, prune, execute-management, promote) through
 * the production fixture, across a real application that leaves the phase open. The four arms per
 * operation are: protection on and ungranted (refused), on and promoted (allowed), on with
 * `allPromoted` — the in-session reset's all-promoted state — (allowed), and off (allowed).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, message, toolPart, observe } from "./cp054-production-fixture.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { buildToolIdList } from "../lib/messages/utils.js"
import { handlePromote } from "../lib/commands/promote.js"
import { mintCallIdFragment } from "../lib/ref-grammar.js"

type F = ReturnType<typeof productionFixture>
type Op = "extract-distill" | "prune"

const TARGET = "bodyBB"
let seq = 0

function fixture(protectedDistilled: boolean): F {
    const f = productionFixture()
    const config: any = f.config
    config.protectedDistilledOutputs = protectedDistilled
    config.protectedCompressedBlocks = false
    // No tool-name protection, so the only relation that can refuse is the re-refinement one.
    config.tools.settings.protectedTools = []
    config.tools.compress.protectedTools = []
    config.commands.protectedTools = []
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.thresholds.managementPhase = 90
    config.contextAwareness.thresholds.critical = 99
    config.contextAwareness.hardFloor.enabled = false
    // A retained reading of ~95% of the fixture's 20K usable capacity: at or above the
    // capacity-threshold an application does not close the phase.
    ;(f.raw.at(-1)!.info as any).tokens.input = 19_000
    f.accept("execute-author")
    f.state.contextAwareness.activated = true
    f.state.phaseReason = "capacity-threshold"
    f.state.contextAwareness.lastTokenCount = 19_000
    f.state.contextAwareness.lastUsagePct = 95
    return f
}

/** One management render: message refs, the tool cache, the tool-id list and map admission. */
function inject(f: F): void {
    for (let i = 0; i < f.raw.length; i++) {
        const m = f.raw[i]
        if (f.state.messageRefs.byRawId.has(m.info.id)) continue
        const ref = `msg${String(i).padStart(4, "0")}`
        f.state.messageRefs.byRawId.set(m.info.id, ref)
        f.state.messageRefs.byRef.set(ref, m.info.id)
    }
    f.ready()
    f.state.toolIdList = buildToolIdList(f.state, f.raw, f.logger, new Set())
    insertManagementContext(f.state, f.config, f.logger, observe(f, f.raw).model)
}

function refFor(f: F, callId: string): string {
    const parent = f.raw.find((m) => m.parts.some((p: any) => p.callID === callId))!
    const siblings = parent.parts.filter((p: any) => p.type === "tool").map((p: any) => p.callID)
    return `${f.state.messageRefs.byRawId.get(parent.info.id)}-${mintCallIdFragment(callId, siblings)}`
}

async function body(f: F, ref: string, op: Op, summary: string): Promise<string> {
    const owner = `s1-author-${++seq}`
    const callId = `s1-call-${seq}`
    f.raw.push(message(owner, 100 + seq, [toolPart(callId, op, "")]))
    await f.own(owner)
    const ctx = f.callContext(owner, callId)
    try {
        return String(
            op === "prune"
                ? await createPruneTool(f.context).execute({ ids: [ref] }, ctx)
                : await createDistillTool(f.context).execute(
                      { targets: [{ id: ref, distillation: summary }] },
                      ctx,
                  ),
        )
    } catch (e) {
        return (e as Error).message
    }
}

async function execute(f: F): Promise<void> {
    const owner = `s1-executor-${++seq}`
    const callId = `s1-execute-${seq}`
    f.raw.push(message(owner, 100 + seq, [toolPart(callId, "execute-management", "")]))
    await f.own(owner)
    await createExecuteTool(f.context).execute({}, f.callContext(owner, callId))
}

/**
 * Admit the raw output, distill it, apply, and re-render — leaving a journal body whose address
 * survived in a phase that is still open, with no grant anywhere. Every precondition the S1 hole
 * needs is asserted, so a later case cannot pass by the setup silently not reaching it.
 */
async function distilledInOpenPhase(protectedDistilled: boolean): Promise<{ f: F; ref: string }> {
    const f = fixture(protectedDistilled)
    inject(f)
    const ref = refFor(f, TARGET)
    assert.equal(
        f.state.manageableIdMap.get(ref),
        TARGET,
        "FIXTURE GUARD: the raw read was admitted",
    )
    const first = await body(f, ref, "extract-distill", "FIRST REFINEMENT")
    assert.equal(f.state.stagedOps.length, 1, first)
    await execute(f)
    assert.equal(
        observe(f, f.raw).table.get(TARGET)?.kind,
        "journal-body",
        "FIXTURE GUARD: distilled",
    )
    assert.equal(
        f.state.contextAwareness.managementPhaseActive,
        true,
        "FIXTURE GUARD: the application left the phase open",
    )
    inject(f)
    assert.equal(f.state.manageableIdMap.get(ref), TARGET, "the address is stable across the apply")
    assert.equal(f.state.promotedCallIds.size, 0, "FIXTURE GUARD: no grant")
    assert.equal(f.state.allPromoted, false, "FIXTURE GUARD: no reset")
    return { f, ref }
}

/** Stage the second operation, then (if it staged) apply it and return the resulting form. */
async function secondOperation(
    f: F,
    ref: string,
    op: Op,
): Promise<{ result: string; staged: number; kind?: string; text?: string }> {
    const result = await body(f, ref, op, "SECOND REFINEMENT")
    const staged = f.state.stagedOps.length
    if (staged > 0) await execute(f)
    const view = observe(f, f.raw)
    return {
        result,
        staged,
        kind: view.table.get(TARGET)?.kind,
        text: view.body(TARGET) ?? undefined,
    }
}

function assertApplied(op: Op, outcome: Awaited<ReturnType<typeof secondOperation>>): void {
    assert.equal(outcome.staged, 1, outcome.result)
    if (op === "prune") assert.equal(outcome.kind, "journal-prune")
    else assert.match(outcome.text ?? "", /SECOND REFINEMENT/)
}

for (const op of ["extract-distill", "prune"] as const) {
    describe(`CP-ctx-067 review S1 — ${op} of a synchronous journal body after an in-phase apply`, () => {
        it("protection on, no grant: refused with the authority rejection, and the body is unchanged", async () => {
            const { f, ref } = await distilledInOpenPhase(true)
            const outcome = await secondOperation(f, ref, op)
            assert.equal(outcome.staged, 0, outcome.result)
            assert.match(
                outcome.result,
                new RegExp(`${ref}: protected — run \`icm-cmd promote ${ref}\` first\\.`),
            )
            assert.equal(outcome.kind, "journal-body")
            assert.match(outcome.text ?? "", /FIRST REFINEMENT/)
            assert.equal(f.state.promotedCallIds.size, 0)
        })

        it("protection on, promoted: the grant lifts it", async () => {
            const { f, ref } = await distilledInOpenPhase(true)
            const promoted = await handlePromote({
                client: f.context.client,
                state: f.state,
                config: f.config,
                logger: f.logger,
                sessionId: f.state.sessionId!,
                messages: f.raw,
                args: [ref],
            })
            assert.equal(promoted.success, true, promoted.message)
            assert.equal(f.state.promotedCallIds.has(TARGET), true)
            assertApplied(op, await secondOperation(f, ref, op))
        })

        it("protection on, in-session reset (allPromoted): allowed without a grant", async () => {
            const { f, ref } = await distilledInOpenPhase(true)
            f.state.allPromoted = true
            assertApplied(op, await secondOperation(f, ref, op))
            assert.equal(f.state.promotedCallIds.size, 0, "no grant was minted")
        })

        it("protection off (the shipped default): allowed without a grant", async () => {
            const { f, ref } = await distilledInOpenPhase(false)
            assertApplied(op, await secondOperation(f, ref, op))
            assert.equal(f.state.promotedCallIds.size, 0)
        })
    })
}
