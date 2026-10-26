import assert from "node:assert/strict"
import { productionFixture, message, text, toolPart, RENDER_NOW } from "./cp054-production-fixture"
import { applyManagement } from "../lib/messages/apply-management"
import { createDistillTool } from "../lib/tools/distill"
import { createExecuteTool } from "../lib/tools/execute"
import type { WithParts } from "../lib/state/types"

export const SUMMARY = "The investigation established the producer's exact identity and preserved the source and its limits. ".repeat(8)
export const DISTILLATION = "Verified evidence and qualifications retained from the original tool output. ".repeat(6)
export const IDENTITY = { providerId: "openai", modelId: "gpt-5.5", apiModelId: "gpt-5.5" }
export const findTool = (messages: readonly WithParts[], callID: string): any =>
    messages.flatMap((m) => m.parts).find((p) => p.type === "tool" && p.callID === callID)

export function fixture() {
    const f = productionFixture({ identity: IDENTITY })
    f.config.protectedCompressedBlocks = false
    f.config.protectedDistilledOutputs = false
    f.state.modelLimitsFor = { ...IDENTITY }
    return f
}
export type Fixture = ReturnType<typeof fixture>

// This is an AUTHORITATIVE transform, not a pure preview: the first binder/render
// records a startup cutoff or permanent no-arm decision. Set init-only policy before
// that first observation. To test an off-policy restart, use a fresh cold-restored
// state; toggling the flag after an earlier render cannot simulate process startup.
export function render(f: Pick<Fixture, "state" | "config" | "logger">, raw: WithParts[], declare?: (ids: string[]) => void) {
    const model = structuredClone(raw)
    const now = Date.now
    try { Date.now = () => RENDER_NOW; applyManagement(f.state, f.logger, f.config, model, { authoritative: true }, declare) }
    finally { Date.now = now }
    return model
}

export async function compress(f: Fixture, summary = SUMMARY) {
    findTool(f.raw, "compress-call").state.input = { topic: "CP054 proof", content: {
        startId: f.ref("R1"), endId: f.ref("R2"), summary,
    }, preserve: [], replace: [] }
    const staged: any = await f.compress([], "R1", "R2", false, summary)
    assert.ok(!staged?.isError, JSON.stringify(staged))
    assert.equal(f.state.stagedOps.length, 1, "real compress staged")
    return staged
}

export async function distill(f: Fixture, targets = [{ id: f.outputRef("bodyBB"), distillation: DISTILLATION }], callID = "distill-call") {
    f.ready()
    await f.own("body-author")
    findTool(f.raw, callID).state.input = structuredClone({ targets })
    return createDistillTool(f.context).execute({ targets }, f.callContext("body-author", callID))
}

export async function execute(f: Fixture, prior = false) {
    const result: any = await f.execute(true, prior)
    assert.ok(!result?.isError, JSON.stringify(result))
    assert.equal(f.state.stagedOps.length, 0)
    return result
}

export async function appendExecute(f: Fixture, id: string) {
    const created = Math.max(...f.raw.map((m) => m.info.time.created)) + 1
    f.raw.push(message(id, created, [toolPart(id, "execute-management", "")]))
    Object.assign(f.raw.at(-1)!.info, { sessionID: f.state.sessionId, providerID: IDENTITY.providerId, modelID: IDENTITY.modelId })
    await f.own(id)
    return createExecuteTool(f.context).execute({}, f.callContext(id, id))
}

export function appendText(f: Fixture, id: string) {
    f.raw.push(message(id, Math.max(...f.raw.map((m) => m.info.time.created)) + 1, [text(`${id}-text`, `New work ${id}`)]))
}
