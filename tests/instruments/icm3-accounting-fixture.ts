import type { LLMRequest, Message } from "@opencode/ai/effect"
import { createFake } from "../../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../../lib/host/v2/capability"
import { createIcmV2SessionState } from "../../lib/host/v2/session-state"
import { createSessionState } from "../../lib/state/state"
import { defaultConfig } from "../../lib/config"
import { createIcmV2Accounting } from "../../lib/host/v2/accounting"
import type { RecordsSession } from "../../lib/host/v2/policy-view"
import type { PreRenderFacts, Reading } from "../../lib/host/v2/owner-contract"
import type { Sources } from "../../lib/host/v2/canonical-counting"

export const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
export const id = (name: string) => `msg_${name}` as Reading["assistantMessageID"]
export const usage = (input = 9999, reasoning = 0) => ({ input, output: 1, reasoning, cache: { read: 0, write: 0 } })
export const canonical = (role: string, name: string | undefined, content: any[]): Message => ({ role, id: name, content } as Message)
export const request = (messages: Message[], header = "header"): LLMRequest => ({ messages,
    system: [{ type: "text", text: header }], tools: [] } as unknown as LLMRequest)
export const native = (seq: number, name: string, content: unknown[] = [], extra: object = {}) => ({ seq,
    message: decodeRow({ id: id(name), type: "assistant", agent: "build", model: { providerID: "test", id: "model" },
        content, time: { created: seq * 100, completed: seq * 100 + 1 }, ...extra }) })

/** The existing accounting-kernel fixture, shared rather than copied into A2. */
export async function setup(extra: object = {}, body = "body", toolInput: object = { path: "a" }, additionalTools: readonly unknown[] = [], name = "read", history: { beforeEnrollment?: true; imported?: true } = {}) {
    const raw = [native(1, "body", [{ type: "tool", id: "call_body", name,
        state: { status: "completed", input: toolInput, content: [{ type: "text", text: body }] },
        time: { created: 100, completed: 101 } }, ...additionalTools]),
        native(2, "reading", [{ type: "text", text: "answer" }], { tokens: usage(), ...extra })]
    const preexisting = history.beforeEnrollment || history.imported
    const fake = createFake(preexisting ? raw : raw.slice(0, 1), { sessionID: SESSION })
    await fake.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    if (history.imported) {
        const imported = await fake.domain.commit(SESSION, { base: 0, author: { kind: "import", anchor: id("reading") }, records: [], groups: [] })
        if (!imported.ok) throw new Error(`fixture import refused: ${JSON.stringify(imported)}`)
    } else await fake.drive.enroll(facts())
    const revision = (await fake.domain.view(SESSION, { presented: false })).revision
    // Ordinary fixtures mean ICM was already active when this request ran. Create
    // the response AFTER real enrollment/prepared binding, using Core's clock;
    // never rewrite the seq or usage of an existing pre-enrollment response.
    await fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("reading"), attempt: 0,
        revision, boundary: facts().model, request: request([]) })
    if (!preexisting) fake.drive.append(native(fake.drive.snapshot().clock + 1, "reading",
        [{ type: "text", text: "answer" }], { tokens: usage(), time: { created: 200, completed: 201 }, ...extra }))
    fake.drive.reading({ assistantMessageID: id("reading"), tokens: (extra as Partial<Reading>).tokens ?? usage() })
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState(); slot.policy.sessionId = SESSION; slot.policy.agentName = "build"
    const config = structuredClone(defaultConfig); config.compactionAuto = false
    const accounting = createIcmV2Accounting({ context: fake.domain, getSlot: () => slot, config, logger })
    const reading = (await fake.domain.readings(SESSION, {})).find((reading) => reading.assistantMessageID === id("reading"))!
    const f: PreRenderFacts = { ...facts(revision), reading, capacity: { ...facts().capacity, auto: false } }
    await accounting.preRender(f)
    const a = canonical("assistant", id("body"), [{ type: "tool-call", id: "call_body", name, input: toolInput }])
    const b = canonical("tool", undefined, [{ type: "tool-result", id: "call_body", name, result: { type: "text", value: body } }])
    const r = canonical("assistant", id("reading"), [{ type: "text", text: "answer" }])
    const sources: Sources = new Map([[a, { row: id("body"), item: 0 }], [b, { row: id("body"), item: 0 }], [r, { row: id("reading") }]])
    const project = (messages: Message[], source: Sources = sources, overrides: object = {}) => accounting.project({ ...f,
        assistantMessageID: id("next"), attempt: 0, request: request(messages), sources: source, ...overrides })
    return { accounting, fake, slot, config, f, reading, a, b, r, sources, project }
}
