import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Context } from "@opencode-v2/plugin"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows, poolRows } from "./host-v2-c0-sessions"
import { userOnly } from "../.c0/packages/plugin/src/promise/acf-context"
import {
    facts,
    fixtureRows,
    SESSION,
    decodeRow,
    tokens,
} from "../.c0/packages/core/test/acf/context/suite"
import { NUMBERED_TYPES, ordinals, plan, render } from "../.c0/packages/core/src/acf/context/labels"
import { present, stripPattern } from "../.c0/packages/core/src/acf/context/present"
import type {
    ContextDomain,
    StoredRow,
    View,
    OwnerHooks,
    LabelTemplate,
} from "../.c0/packages/plugin/src/promise/acf-context"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { icmLabelTemplate, commitLabelTemplate, sameLabelTemplate } from "../lib/host/v2/labels"
import {
    createIcmV2Owner,
    type IcmV2OwnerSession,
} from "../lib/host/v2/owner"
import { INACTIVE_REPORT, inactiveRegistrationReport } from "../lib/host/v2/capability"
import { createIcmV2State, encodeIcmV2State, decodeIcmV2State } from "../lib/host/v2/state"
import { registerTextCompletion, type CompletedText } from "../lib/host/v2/text"
import { IcmV2CommitRejected, restorePolicyHistory } from "../lib/host/v2/lifecycle"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { commitIcmV2State } from "../lib/host/v2/state-commit"
import type { StagedOperation } from "../lib/state/types"
import { stripIcmMessageIdTags } from "../lib/messages/utils"
import * as Local from "../lib/host/v2/owner-contract"
import type { CoreViewRow } from "../lib/host/v2/records/types"
import type * as Core from "../.c0/packages/plugin/src/promise/acf-context"
import { HOOK_BUDGETS } from "../.c0/packages/plugin/src/promise/acf-context"
import type * as Public from "@opencode/plugin/promise/acf-context"

type Both<A, B> = [[A] extends [B] ? true : false, [B] extends [A] ? true : false]
type SameKeys<A, B> = [Exclude<keyof A, keyof B> | Exclude<keyof B, keyof A>] extends [never] ? true : false
type ViewRow<V extends { readonly rows: readonly unknown[] }> = V["rows"][number]
type HookInput<H, K extends keyof H> = Parameters<Extract<NonNullable<H[K]>, (...args: any[]) => any>>[0]
/** A hook's settled result. Q-AX (dc53): an optional key on a returned shape is assignable both ways, so neither
 * `Both<>` nor the top-level and hook-input `SameKeys` can see it; these result-key checks can. */
type HookOutput<H, K extends keyof H> = Awaited<ReturnType<Extract<NonNullable<H[K]>, (...args: any[]) => any>>>
type ExtraEvent =
    | Core.LifecycleEvent
    | { readonly type: "invented"; readonly sessionID: Session.ID }
const unionNegative: Both<Core.LifecycleEvent, ExtraEvent> = [true, false]
// @ts-expect-error A mismatched union member cannot be widened to boolean and accept true.
const unionWrong: Both<Core.LifecycleEvent, ExtraEvent> = [true, true]
void [unionNegative, unionWrong]
const contractTypes: [
    Both<Local.ContextDomain, Core.ContextDomain>,
    SameKeys<Local.ContextDomain, Core.ContextDomain>,
    Both<Local.RegisterInput, Core.RegisterInput>,
    SameKeys<Local.RegisterInput, Core.RegisterInput>,
    Both<Local.OwnerHooks, Core.OwnerHooks>,
    SameKeys<Local.OwnerHooks, Core.OwnerHooks>,
    Both<Local.View, Core.View>,
    SameKeys<Local.View, Core.View>,
    Both<Local.LabelTemplate, Core.LabelTemplate>,
    SameKeys<Local.LabelTemplate, Core.LabelTemplate>,
    Both<Local.LifecycleEvent, Core.LifecycleEvent>,
    SameKeys<Local.LifecycleEvent, Core.LifecycleEvent>,
    Both<Local.Reading, Core.Reading>,
    SameKeys<Local.Reading, Core.Reading>,
    Both<Local.CommitResult, Core.CommitResult>,
    SameKeys<Local.CommitResult, Core.CommitResult>,
    Both<Local.PreRenderFacts, Core.PreRenderFacts>,
    SameKeys<Local.PreRenderFacts, Core.PreRenderFacts>,
    Both<Local.Lineage, Core.Lineage>,
    SameKeys<Local.Lineage, Core.Lineage>,
    Both<Local.LineageEntry, Core.LineageEntry>,
    SameKeys<Local.LineageEntry, Core.LineageEntry>,
    Both<typeof Local.lineage, typeof Core.lineage>,
    SameKeys<typeof Local.lineage, typeof Core.lineage>,
    Both<typeof Local.applies, typeof Core.applies>,
    SameKeys<typeof Local.applies, typeof Core.applies>,
    Both<typeof Local.contains, typeof Core.contains>,
    SameKeys<typeof Local.contains, typeof Core.contains>,
    Both<Public.LineageEntry, Core.LineageEntry>,
    SameKeys<Public.LineageEntry, Core.LineageEntry>,
    Both<typeof Public.lineage, typeof Core.lineage>,
    SameKeys<typeof Public.lineage, typeof Core.lineage>,
    Both<Local.OwnsFacts, Core.OwnsFacts>,
    SameKeys<Local.OwnsFacts, Core.OwnsFacts>,
    // Nested element types (e492, Q-AT): a top-level check cannot see a new optional key on an
    // element, which is how View.rows' `userOnly` passed the typecheck unchanged.
    Both<ViewRow<Local.View>, ViewRow<Core.View>>,
    SameKeys<ViewRow<Local.View>, ViewRow<Core.View>>,
    Both<CoreViewRow, ViewRow<Core.View>>,
    SameKeys<CoreViewRow, ViewRow<Core.View>>,
    Both<Local.View["records"][number], Core.View["records"][number]>,
    SameKeys<Local.View["records"][number], Core.View["records"][number]>,
    Both<Local.View["commits"][number], Core.View["commits"][number]>,
    SameKeys<Local.View["commits"][number], Core.View["commits"][number]>,
    Both<NonNullable<Local.View["population"]>, NonNullable<Core.View["population"]>>,
    SameKeys<NonNullable<Local.View["population"]>, NonNullable<Core.View["population"]>>,
    Both<HookInput<Local.OwnerHooks, "floor">, HookInput<Core.OwnerHooks, "floor">>,
    SameKeys<HookInput<Local.OwnerHooks, "floor">, HookInput<Core.OwnerHooks, "floor">>,
    Both<HookInput<Local.OwnerHooks, "prepared">, HookInput<Core.OwnerHooks, "prepared">>,
    SameKeys<HookInput<Local.OwnerHooks, "prepared">, HookInput<Core.OwnerHooks, "prepared">>,
    Both<HookInput<Local.OwnerHooks, "project">, HookInput<Core.OwnerHooks, "project">>,
    SameKeys<HookInput<Local.OwnerHooks, "project">, HookInput<Core.OwnerHooks, "project">>,
    Both<HookOutput<Local.OwnerHooks, "project">, HookOutput<Core.OwnerHooks, "project">>,
    SameKeys<HookOutput<Local.OwnerHooks, "project">, HookOutput<Core.OwnerHooks, "project">>,
    Both<HookOutput<Local.OwnerHooks, "floor">, HookOutput<Core.OwnerHooks, "floor">>,
    SameKeys<HookOutput<Local.OwnerHooks, "floor">, HookOutput<Core.OwnerHooks, "floor">>,
] = [
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
    [true, true], true,
]
// Control for the hook-result checks: the project answer before Q-AX (dc53) still passes `Both` and fails only
// `SameKeys`, so a local contract without `outputBudget` cannot pass the result-key check above.
type PreQaxProjection = Omit<HookOutput<Core.OwnerHooks, "project">, "outputBudget">
const resultBoth: Both<PreQaxProjection, HookOutput<Core.OwnerHooks, "project">> = [true, true]
const resultKeys: SameKeys<PreQaxProjection, HookOutput<Core.OwnerHooks, "project">> = false
// @ts-expect-error The pre-Q-AX project answer lacks Core's `outputBudget` key.
const resultKeysWrong: SameKeys<PreQaxProjection, HookOutput<Core.OwnerHooks, "project">> = true
void [resultBoth, resultKeys, resultKeysWrong]
// Control for the nested checks: the row shape before Q-AT still passes `Both` (an optional key
// is assignable both ways) and fails only `SameKeys`, the check that now guards it.
type PreQatRow = Omit<ViewRow<Core.View>, "userOnly">
const nestedBoth: Both<PreQatRow, ViewRow<Core.View>> = [true, true]
const nestedKeys: SameKeys<PreQatRow, ViewRow<Core.View>> = false
// @ts-expect-error The pre-Q-AT row lacks Core's `userOnly` key.
const nestedKeysWrong: SameKeys<PreQatRow, ViewRow<Core.View>> = true
void [nestedBoth, nestedKeys, nestedKeysWrong]
// Controls for the 91c3041c43 owns/hook forms: each check above discriminates the drift it guards.
type Owns = Core.RegisterInput["owns"]
// Same return type, so only the missing fourth argument differs.
type ThreeArgumentOwns = (...args: [Parameters<Owns>[0], Parameters<Owns>[1], Parameters<Owns>[2]]) => ReturnType<Owns>
const ownsArity: Both<Owns, ThreeArgumentOwns> = [false, true]
// @ts-expect-error The pre-pin three-argument Promise owns is not the contract's owns.
const ownsArityWrong: Both<Owns, ThreeArgumentOwns> = [true, true]
// Pre-pin Promise-only hooks are assignable to the contract but narrower than its T | Promise<T>.
type PromiseOnlyHooks = {
    readonly [K in keyof Core.OwnerHooks]: (...args: Parameters<Core.OwnerHooks[K]>) => Promise<Awaited<ReturnType<Core.OwnerHooks[K]>>>
}
const icmHooks: Both<PromiseOnlyHooks, Core.OwnerHooks> = [true, false]
// @ts-expect-error Promise-only hooks are not the contract's hooks.
const icmHooksWrong: Both<PromiseOnlyHooks, Core.OwnerHooks> = [true, true]
const factsKeys: SameKeys<Core.OwnsFacts, { readonly parentID: Session.ID | undefined; readonly agent: string }> = false
// @ts-expect-error An extra facts key is a key-set difference.
const factsKeysWrong: SameKeys<Core.OwnsFacts, { readonly parentID: Session.ID | undefined; readonly agent: string }> = true
void [ownsArity, ownsArityWrong, icmHooks, icmHooksWrong, factsKeys, factsKeysWrong]
const PARENT = "ses_owns_parent" as Session.ID
const { notices: _requiredNotices, ...withoutNotices } = facts()
// @ts-expect-error Required serving-request notice policy cannot be omitted locally.
const missingNotices: Local.PreRenderFacts = withoutNotices
void missingNotices

function sharedRuntimeTypeNegatives(api: typeof Public) {
    // @ts-expect-error Unit identity is never a numeric ordinal.
    api.applies({ unit: 7 }, { lo: 0, hi: 2 }, new Map())
    // @ts-expect-error The population is a closed interval, not its lower bound.
    api.lineage([], 0)
}
void sharedRuntimeTypeNegatives

test("C0: local Promise types are bidirectional and hook budgets equal the frozen export", () => {
    assert.ok(contractTypes.flat().every(Boolean))
    assert.deepEqual(Local.ICM_HOOK_BUDGETS, HOOK_BUDGETS)
})

test("C0 key sets: actual compiler rejects a missing optional enrollment field", { timeout: 90_000 }, () => {
    const file = resolve("tests/host-v2-m1c.test.ts"), owner = resolve("lib/host/v2/owner-contract.ts")
    const configFile = ts.readConfigFile("tsconfig.typecheck.json", ts.sys.readFile)
    assert.equal(configFile.error, undefined)
    const config = ts.parseJsonConfigFileContent(configFile.config, ts.sys, process.cwd())
    const compile = (source?: string) => {
        const host = ts.createCompilerHost(config.options), original = host.getSourceFile.bind(host)
        host.getSourceFile = (name, language, onError, fresh) => source !== undefined && resolve(name) === owner
            ? ts.createSourceFile(name, source, language, true) : original(name, language, onError, fresh)
        const program = ts.createProgram([file], config.options, host)
        const parsed = program.getSourceFile(file)!
        const matrix = parsed.statements.find((node) => ts.isVariableStatement(node) &&
            node.declarationList.declarations.some((decl) => ts.isIdentifier(decl.name) && decl.name.text === "contractTypes"))!
        const diagnostics = ts.getPreEmitDiagnostics(program)
        const keys = diagnostics.filter((d) => d.code === 2322 && d.file && resolve(d.file.fileName) === file &&
            d.start !== undefined && d.start >= matrix.pos && d.start < matrix.end &&
            ts.flattenDiagnosticMessageText(d.messageText, " ").includes("'true' is not assignable to type 'false'"))
        return { diagnostics, keys, text: ts.formatDiagnostics(diagnostics, {
            getCurrentDirectory: () => process.cwd(), getCanonicalFileName: (name) => name, getNewLine: () => "\n",
        }) }
    }
    const actual = compile()
    // Compiler diagnostics are data at this assertion boundary, never an import
    // failure classified as a mutation kill. Optional-key drift must hit the matrix.
    assert.equal(actual.keys.length, 0, actual.text)
    assert.equal(actual.diagnostics.length, 0, actual.text)
    const source = readFileSync(owner, "utf8"), field = "    readonly enrolledSeq?: number"
    assert.equal(source.split(field).length, 2)
    const missing = compile(source.replace(field, ""))
    assert.ok(missing.keys.length > 0, `missing expected key-set TS2322 diagnostic:\n${missing.text}`)
})

test("S-5: production compiler program includes the local contract and no ignored C0 source", () => {
    const files = execFileSync(
        process.execPath,
        ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--listFilesOnly"],
        { encoding: "utf8" },
    ).replaceAll("\\", "/")
    assert.ok(files.includes("/lib/host/v2/owner-contract.ts"))
    assert.equal(files.includes("/.c0/"), false)
})

const id = (value: string) => value as SessionMessage.ID
const sid = (value: string) => value as Session.ID
const config = () => deepCloneConfig(defaultConfig)
const label = () => icmLabelTemplate(config())
const row = (name: string) => structuredClone(fixtureRows().find((row) => row.message.id === name)!)
const nativeRows = () => sessionRows((row) => row.seq <= 7)
const plainRow = (seq: number, text = "raw"): StoredRow => ({
    seq,
    message: decodeRow({ id: `msg_test_${seq}`, type: "synthetic", text, time: { created: seq } }),
})
const op = (seq: number): StagedOperation => ({
    tool: "prune",
    seq,
    callIDs: [`call_${seq}`],
    origins: new Map(),
    plannedDelta: 4,
    counterEpoch: "test",
})
function harness(
    core = createFake(nativeRows(), { sessionID: SESSION }),
    overrides: {
        context?: ContextDomain
        ready?: () => boolean
        subagent?: boolean
        hooks?: Partial<OwnerHooks>
        cfg?: ReturnType<typeof config>
        operationSurvives?: (op: StagedOperation, view: View) => Promise<boolean>
    } = {},
) {
    const log: Array<[string, unknown]> = []
    const invalidations: string[] = []
    const dropped: number[] = []
    const restored: string[] = []
    const dead = new Set<number>()
    const cfg = overrides.cfg ?? config()
    const owner = createIcmV2Owner(
        { context: overrides.context ?? core.domain },
        {
            config: cfg,
            enrollmentReady: overrides.ready ?? (() => true), // Fake only. server.ts is never enabled.
            isSubagent: async () => overrides.subagent ?? false,
            reader: {
                restore: async (sessionID, _entry, _view) => {
                    restored.push(sessionID)
                },
                // The reader answers one reaction's whole queue; this fixture probes each op in order.
                operationsSurvive: async (_sessionID, operations, view) => {
                    const verdicts: boolean[] = []
                    for (const operation of operations) verdicts.push(overrides.operationSurvives
                        ? await overrides.operationSurvives(operation, view)
                        : !dead.has(operation.seq))
                    return verdicts
                },
            },
            hooks: {
                preRender: async () => {},
                project: async () => ({ figure: 17, overTrigger: false }),
                floor: async () => ({}),
                prepared: async () => {},
                ...overrides.hooks,
            },
            invalidatePlaceholders: (sessionID) => invalidations.push(sessionID),
            queueDropped: (_sessionID, count) => dropped.push(count),
            log: (message, detail) => log.push([message, detail]),
        },
    )
    return { core, owner, log, invalidations, dropped, restored, dead }
}
async function enrolled(h = harness()) {
    const registrationHandle = await h.owner.register()
    await h.core.drive.enroll(facts())
    await h.owner.registration.hooks.preRender(facts())
    return { ...h, registrationHandle }
}
async function writeState(h: ReturnType<typeof harness>, state = createIcmV2State()) {
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "operator" },
                records: [],
                state: encodeIcmV2State(state),
            })
        ).ok,
        true,
    )
    // Loading the state is a cold-process operation, not a policy rollback on revert.
    await h.owner.registration.hooks.lifecycle({
        type: "import",
        sessionID: SESSION,
        revision: view.revision,
    })
}

test("T-LAB: exact template, widening, emit false is not a null template", () => {
    assert.deepEqual(label(), {
        separator: "\n",
        open: "<icm-id>",
        prefix: "msg",
        blockPrefix: "b",
        minDigits: 4,
        close: "</icm-id>",
        emit: true,
    })
    assert.equal(render(10000, label()), "\n<icm-id>msg10000</icm-id>")
    const cfg = config()
    cfg.tools.compress.permission = "deny"
    assert.equal(icmLabelTemplate(cfg).emit, false)
    assert.equal(sameLabelTemplate(null, label()), false)
    for (const key of Object.keys(label()) as Array<keyof LabelTemplate>) {
        const changed = {
            ...label(),
            [key]: key === "emit" ? false : key === "minDigits" ? 5 : "other",
        }
        assert.equal(sameLabelTemplate(changed, label()), false, key)
    }
})

test("T-LAB: numbered types, background/incomplete consume ordinals but no label", () => {
    assert.deepEqual(NUMBERED_TYPES, [
        "user",
        "synthetic",
        "skill",
        "shell",
        "location-switched",
        "assistant",
        "compaction",
    ])
    const rows = sessionRows((row) => row.seq <= 15)
    const numbers = ordinals(rows)
    const labels = plan(present(rows, [], { template: label() }), numbers, label())
    // Q-AT: a numbered type takes an ordinal unless it is a user-only note.
    for (const row of rows) {
        assert.equal(
            numbers.get(row.message.id) !== undefined,
            (NUMBERED_TYPES as readonly string[]).includes(row.message.type) && !userOnly(row.message),
        )
    }
    for (const name of ["msg_shell", "msg_background", "msg_compacting"]) {
        assert.ok(numbers.has(id(name)))
        assert.equal(
            labels.some((entry) => entry.messageID === name),
            false,
        )
    }
    for (const name of [
        "msg_user",
        "msg_notice",
        "msg_skill",
        "msg_location",
        "msg_compaction",
        "msg_text",
    ]) {
        assert.equal(labels.find((entry) => entry.messageID === name)?.kind, "trailing", name)
    }
    assert.equal(labels.find((entry) => entry.messageID === "msg_tools")?.kind, "tool")
    const frozen = ordinals(rows, [{ messageID: id("msg_user"), ordinal: 50 }])
    assert.equal(frozen.get(id("msg_user")), 50)
    assert.equal(frozen.get(id("msg_text")), 51)
    assert.deepEqual(ordinals(rows), ordinals(structuredClone(rows))) // cold restart
})

test("T-LAB: user visibility, file-only and empty rows; dropped/kept ordinals do not get invented", () => {
    let fileOnly = row("msg_user")
    if (fileOnly.message.type !== "user") throw new Error("fixture")
    fileOnly = { ...fileOnly, message: { ...fileOnly.message, text: "" } }
    assert.equal(plan([fileOnly], ordinals([fileOnly]), label()).length, 1)
    const empty = plainRow(0, "")
    assert.equal(plan([empty], ordinals([empty]), label()).length, 0)
    assert.equal(plan([fileOnly], new Map(), label()).length, 0)
})

test("T-LAB: last local completed or errored labels, running/aborted last suppress; hosted fallback and structured output", () => {
    let source = row("msg_tools")
    if (source.message.type !== "assistant") throw new Error("fixture")
    const tools = source.message.content.filter((item) => item.type === "tool")
    assert.equal(plan([source], ordinals([source]), label())[0]?.kind, "tool")
    assert.deepEqual(plan([source], ordinals([source]), label())[0], {
        messageID: source.message.id,
        kind: "tool",
        callID: "c2",
        format: "content",
        text: render(0, label()),
    })
    const hosted = row("msg_hosted")
    if (hosted.message.type !== "assistant") throw new Error("fixture")
    source = {
        ...source,
        message: { ...source.message, content: [...tools, ...hosted.message.content] },
    }
    if (source.message.type !== "assistant") throw new Error("fixture")
    assert.equal(
        (plan([source], ordinals([source]), label())[0] as { callID: string }).callID,
        "c2",
    )
    assert.equal(plan([hosted], ordinals([hosted]), label())[0]?.kind, "trailing")
    for (const status of ["error", "running", "aborted"] as const) {
        // Test placement's documented predicate; producer-shaped terminal/error
        // rows are independently decoded in the frozen contract suite.
        const last = { ...tools[1], state: { ...tools[1].state, status } } as (typeof tools)[number]
        const changed: StoredRow = {
            ...source,
            message: { ...source.message, content: [tools[0], last] },
        }
        // CP-ocp-097 17.44 (C0 e025): an errored LOCAL terminal tool now carries the row label
        // (inside its error.message); a running or aborted last tool still suppresses placement.
        const expected: readonly object[] =
            status === "error"
                ? [{ messageID: source.message.id, kind: "tool", callID: "c2", format: "error", text: render(0, label()) }]
                : []
        assert.deepEqual(plan([changed], ordinals([changed]), label()), expected, status)
        const hostedLast: StoredRow = {
            ...source,
            message: { ...source.message, content: [last, ...hosted.message.content] },
        }
        assert.deepEqual(plan([hostedLast], ordinals([hostedLast]), label()), expected, `hosted/${status}`)
    }
    // The kept asymmetry: a last LOCAL nonterminal tool blocks earlier placement; only a
    // provider-executed last tool scans back for the last local terminal (completed or errored) tool.
    const failed = { ...tools[1], state: { ...tools[1].state, status: "error" } } as (typeof tools)[number]
    const running = { ...tools[0], state: { ...tools[0].state, status: "running" } } as (typeof tools)[number]
    const blocked: StoredRow = { ...source, message: { ...source.message, content: [failed, running] } }
    assert.deepEqual(plan([blocked], ordinals([blocked]), label()), [], "[error, running]")
    const scanned: StoredRow = {
        ...source,
        message: { ...source.message, content: [failed, running, ...hosted.message.content] },
    }
    assert.equal((plan([scanned], ordinals([scanned]), label())[0] as { callID?: string } | undefined)?.callID, "c2",
        "[error, running, hosted]")
})

test("T-LAB: placement follows records; carrier keeps its frozen block label only", async () => {
    const h = await enrolled()
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "operator" },
                records: [
                    {
                        id: "drop",
                        kind: "dropItem",
                        target: { messageID: id("msg_tools"), callID: "c2" },
                    },
                    {
                        id: "carrier",
                        kind: "carrier",
                        anchor: id("msg_user"),
                        text: "summary\n<icm-id>b7</icm-id>",
                    },
                ],
            })
        ).ok,
        true,
    )
    const shown = h.core.drive.present()
    assert.equal(
        (shown.labels.find((item) => item.messageID === "msg_tools") as { callID: string }).callID,
        "c1",
    )
    assert.equal(
        shown.labels.some((item) => item.messageID === "ctx_carrier"),
        false,
    )
    assert.ok(JSON.stringify(shown.rows).includes("<icm-id>b7</icm-id>"))
})

test("T-LAB: strip grammar exactly matches v1, with no preceding separator removal", () => {
    // Frozen oracle: canonical 92e6c4f utils.ts:25–28 + ref-grammar.ts:51.
    const oracle = /<icm-id>(?:msg\d{4,}|b\d+)<\/icm-id>/g
    assert.equal(stripPattern(label()).source, oracle.source)
    const corpus = [
        "msg0000",
        "msg10000",
        "b1",
        "b0",
        "b012",
        "msg00000",
        "msg12",
        "msg123",
        "MSG0000",
        "b",
        "b-1",
    ]
    for (const token of corpus) {
        const input = `before\n<icm-id>${token}</icm-id>inline<icm-id>${token}</icm-id>after`
        const expected = input.replace(oracle, "")
        assert.equal(input.replace(stripPattern(label()), ""), expected)
        assert.equal(stripIcmMessageIdTags(input), expected)
    }
    assert.equal(stripIcmMessageIdTags("before\n<icm-id>msg0000</icm-id>"), "before\n")
})

test("T-LAB: compress deny suppresses labels but strips source classes, never products/hosted/reasoning/input", async () => {
    const cfg = config()
    cfg.tools.compress.permission = "deny"
    const h = await enrolled(harness(createFake(poolRows(), { sessionID: SESSION }), { cfg }))
    const shown = h.core.drive.present()
    assert.deepEqual(shown.labels, [])
    const user = shown.rows.find((row) => row.message.id === "msg_user")!.message
    assert.equal("text" in user && user.text.includes("<icm-id>"), false)
    const rendered = JSON.stringify(shown.rows)
    assert.ok(rendered.includes("Reason <icm-id>b1</icm-id>"))
    assert.ok(rendered.includes("Hosted <icm-id>b1</icm-id>"))
    assert.ok(rendered.includes("Instructions\\n<icm-id>msg0000</icm-id>"))
    // Synthetic !-shell completion is a numbered single-text source row too.
    const shell = plainRow(100, "<user_shell>cmd</user_shell>\n<icm-id>b1</icm-id>")
    assert.equal(
        (present([shell], [], { template: icmLabelTemplate(cfg) })[0].message as { text: string })
            .text,
        "<user_shell>cmd</user_shell>\n",
    )
})

test("T-LAB: template update is exactly one CAS commit; no-op writes nothing, rejection never refreshes", async () => {
    const h = await enrolled()
    let calls = 0
    const context = {
        commit: async (...args: Parameters<ContextDomain["commit"]>) => {
            calls++
            return h.core.domain.commit(...args)
        },
    }
    const view = await h.core.domain.view(SESSION, { presented: false })
    const changed = { ...label(), emit: false }
    const entry = h.owner.sessions.get(SESSION)!
    assert.equal((await commitLabelTemplate(context, SESSION, view, changed, entry))?.ok, true)
    const current = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(await commitLabelTemplate(context, SESSION, current, changed, entry), null)
    assert.equal(calls, 1)
    assert.deepEqual(await commitLabelTemplate(context, SESSION, view, changed, entry), {
        ok: false,
        rejected: [{ code: "stale-base" }],
    })
    assert.equal(calls, 2)
})

test("T-LAB: text.completed strips stored text only for owned sessions, even with labels denied", async () => {
    let callback!: (event: CompletedText) => void
    let disposed = false
    const registration = await registerTextCompletion(
        {
            hook: async (name, fn) => {
                assert.equal(name, "text.completed")
                callback = fn
                return {
                    dispose: async () => {
                        disposed = true
                    },
                }
            },
        },
        (sessionID) => sessionID === SESSION,
    )
    const event = {
        sessionID: SESSION,
        agent: "build",
        model: { id: "model", providerID: "test" },
        assistantMessageID: "msg_new",
        ordinal: 0,
        text: "x\n<icm-id>msg10000</icm-id>",
    }
    callback(event)
    assert.equal(event.text, "x\n")
    const foreign = { ...event, sessionID: "foreign", text: "<icm-id>b1</icm-id>" }
    callback(foreign)
    assert.equal(foreign.text, "<icm-id>b1</icm-id>")
    await registration.dispose()
    assert.equal(disposed, true)
})

test("C-5: readiness and v1 enrollment rules; primary disabled name still enrolls", async () => {
    let ready = false
    const cfg = config()
    cfg.contextAwareness.disabledAgents = ["build"]
    const h = harness(createFake(nativeRows(), { sessionID: SESSION, parentID: PARENT }), { ready: () => ready, subagent: true, cfg })
    await assert.rejects(h.owner.register(), /not ready/)
    assert.equal(h.owner.sessions.size, 0)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).owner, undefined)
    ready = true
    await h.owner.register()
    await h.core.drive.enroll(facts())
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).owner, undefined)
    const primary = await enrolled(harness(undefined, { cfg }))
    assert.equal((await primary.core.domain.view(SESSION, { presented: false })).owner, "icm")
    assert.ok(primary.owner.sessions.get(SESSION)?.policy?.enrolledContextAwareness)
})

test("C-5: each ownership gate discriminates independently", async () => {
    // Part 2: `enabled: false` is no longer a term of this regular owner's predicate. A disabled
    // activation never builds this owner; it registers the minimal declining owner instead
    // (activation-services.ts, via FOUNDATION_OWNER), so the old "enabled gate" case has no subject here.
    // A missing agent is OWNED: Core passes the agent through unchanged and an empty value must never
    // hand an enrolled session over (the old expectation, `false`, is exactly the W-3 defect).
    assert.equal(
        harness().owner.registration.owns(SESSION, "" as never, facts().model, { parentID: PARENT }),
        true,
    )
    // Control for the case above: a configured disabled name still declines a subagent, so `true` is not vacuous.
    const cfg2 = config()
    cfg2.contextAwareness.disabledAgents = ["build"]
    assert.equal(
        harness(undefined, { cfg: cfg2 }).owner.registration.owns(SESSION, facts().agent, facts().model, { parentID: PARENT }),
        false,
    )
    assert.equal(
        harness(undefined, { cfg: cfg2 }).owner.registration.owns(SESSION, facts().agent, facts().model, { parentID: undefined }),
        true,
    )
    const core = createFake(nativeRows(), { sessionID: SESSION })
    const pure = harness(core, {
        context: {
            ...core.domain,
            view: async () => {
                throw new Error("owns must not read")
            },
        },
    })
    assert.equal(pure.owner.registration.owns(SESSION, facts().agent, facts().model, { parentID: undefined }), true)
    assert.equal(pure.owner.sessions.size, 0)
    assert.deepEqual(pure.restored, [])
})

test("C-5: first preRender changes the init-only template once, not on every revision", async () => {
    const original = await enrolled()
    const cfg = config()
    cfg.tools.compress.permission = "deny"
    let commits = 0
    let reads = 0
    const context = {
        ...original.core.domain,
        view: async (...args: Parameters<ContextDomain["view"]>) => {
            reads++
            return original.core.domain.view(...args)
        },
        commit: async (...args: Parameters<ContextDomain["commit"]>) => {
            commits++
            return original.core.domain.commit(...args)
        },
    }
    const next = harness(original.core, { cfg, context })
    await next.owner.register()
    await next.owner.registration.hooks.preRender(facts())
    const coldReads = reads
    assert.ok(coldReads > 0 && coldReads <= 2, "R87 admits one cold metadata read plus its final HEAD check")
    await next.owner.registration.hooks.preRender(facts())
    assert.equal(commits, 1)
    assert.equal(reads, coldReads, "ordinary preparation adds no metadata reads")
    assert.equal((await context.view(SESSION, { presented: false })).template?.emit, false)
})

test("C-5: per-plugin ctx identity, API failure and ordinary failure", async () => {
    const h = harness()
    const wrong = harness(h.core, { context: h.core.asOwner("other-plugin") })
    // Part 2: Core binds the register caller to the declared owner identity, so offering the ICM owner
    // through another plugin's context is a defect rejected AT REGISTRATION (ContextOwnerMismatch), not
    // an inactive report and not an owner that is later outvoted at commit time.
    await assert.rejects(
        wrong.owner.register(),
        (error: any) => error?._tag === "ContextOwnerMismatch" && error.caller === "other-plugin" && error.owner === "icm",
    )
    // The real owner registers through its own context and enrolls, so the foreign refusal below is
    // discriminating (an unenrolled session would also say not-owner, which would prove nothing).
    await h.owner.register()
    assert.equal(await h.core.drive.enroll(facts()), true)
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(view.owner, "icm")
    assert.deepEqual(
        await wrong.owner.context.commit(SESSION, {
            base: view.revision,
            records: [],
            author: { kind: "operator" },
        }),
        { ok: false, rejected: [{ code: "not-owner" }] },
    )
    // owner.register refuses; activation maps the refusal (necessity N5 retired registerIcmV2Owner;
    // an absent subsystem is host-v2-activation's "absent/incompatible Core registers none").
    const refusal = (owner: { register(): Promise<unknown> }) =>
        owner.register().then(() => assert.fail("registration must be refused"), (cause: unknown) => cause)
    const errorContext: ContextDomain = {
        ...h.core.domain,
        register: async () => {
            throw { _tag: "ContextApiIncompatible", core: 2, plugin: 1 }
        },
    }
    const incompatible = harness(h.core, { context: errorContext })
    assert.equal(inactiveRegistrationReport(await refusal(incompatible.owner)), INACTIVE_REPORT)
    const failing = harness(h.core, {
        context: {
            ...errorContext,
            register: async () => {
                throw new Error("ordinary failure")
            },
        },
    })
    const ordinary = await refusal(failing.owner)
    assert.match(String(ordinary), /ordinary failure/)
    assert.equal(inactiveRegistrationReport(ordinary), undefined, "an ordinary failure is a defect, not inactivity")
})

test("C-5: dispatch all four request hooks, first-process template sync, no ICM budget warning (Core's), and disposal", async () => {
    const called: string[] = []
    const h = await enrolled(
        harness(undefined, {
            hooks: {
                preRender: async () => {
                    called.push("preRender")
                },
                project: async () => {
                    called.push("project")
                    return { figure: 17, overTrigger: false }
                },
                floor: async () => {
                    called.push("floor")
                    return {}
                },
                prepared: async () => {
                    called.push("prepared")
                },
            },
        }),
    )
    called.length = 0
    h.log.length = 0
    await h.owner.registration.hooks.preRender(facts())
    await h.owner.registration.hooks.preRender(facts())
    await h.owner.registration.hooks.project({
        ...facts(),
        assistantMessageID: id("msg_next"),
        attempt: 1,
        request: { messages: [], system: [], tools: [] } as never,
        sources: new Map(),
    })
    await h.owner.registration.hooks.floor({
        sessionID: SESSION,
        revision: 0,
        projected: 17,
        tailSeq: 7,
        mode: "prepare",
    })
    await h.owner.registration.hooks.prepared({
        sessionID: SESSION,
        assistantMessageID: id("msg_next"),
        attempt: 1,
        revision: 0,
        request: {} as never,
        boundary: "latest",
        population: { boundary: 0, skipped: [] },
        intervals: [],
    })
    assert.deepEqual(called, ["preRender", "preRender", "project", "floor", "prepared"])
    assert.equal(h.log.filter(([message]) => /budget/i.test(message)).length, 0)
    await assert.rejects(h.owner.register(), /already registered/)
    await h.registrationHandle.dispose()
    assert.equal(h.owner.sessions.size, 0)
    // The enrolled session stays Core-gated as managed while its owner is absent: neither native
    // compaction nor an ICM hook runs (Part 2 status object, not the old bare string).
    assert.deepEqual(h.core.drive.status(), { enrolled: true, owner: "icm", status: "absent", mode: "managed" })
})

test("T-LIFE: revert repairs only deleted invoker; records die with author, policy history stays", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.checkpointEpoch = 3
    state.managementCycleCount = 9
    state.blockLabelHighWater = 12
    state.initManagementUsedThisEpoch = true
    state.initControlRecord = {
        messageID: "msg_tools",
        seq: 3,
        source: "tool",
        callID: "c1",
        epoch: 3,
        used: false,
    }
    await writeState(h, state)
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.phaseReason = "optimization-checkpoint"
    entry.policy!.stagedOps = [op(1), op(2)]
    h.dead.add(2)
    entry.preparedPopulation = {
        assistantMessageID: id("msg_text"),
        boundary: "latest",
        population: { boundary: 0, skipped: [] },
        intervals: [],
    }
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    entry.queueBasis = (
        await readPolicyView(h.core.domain, SESSION, entry, defaultConfig, {
            info() {},
            debug() {},
            warn() {},
            error() {},
        } as any)
    ).basis
    entry.shellResultSpans.set(id("msg_user"), {
        bodyStart: 1,
        bodyEnd: 2,
        callID: "sh_invalidation_fixture",
        command: "",
        head: "",
        tail: "",
    })
    await h.core.drive.revert(3)
    const durable = decodeIcmV2State(
        (await h.core.domain.view(SESSION, { presented: false })).state,
    )
    assert.equal(durable.initControlRecord, null)
    assert.equal(durable.initManagementUsedThisEpoch, false)
    assert.equal(durable.managementCycleCount, 9)
    assert.equal(durable.blockLabelHighWater, 12)
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)
    assert.equal(entry.preparedPopulation, null)
    assert.equal(entry.queueBasis, null)
    assert.equal(entry.shellResultSpans.size, 0)
    assert.deepEqual(h.dropped, [2]) // orphan close announces the whole discarded queue once
    assert.ok(h.invalidations.length > 0)
})

test("T-LIFE: revert before/after author boundaries and a stored released retirement never revives", async () => {
    const h = await enrolled()
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "tool-call", messageID: id("msg_tools"), callID: "c1" },
                records: [
                    {
                        kind: "replace",
                        id: "r",
                        field: "text",
                        target: { messageID: id("msg_user") },
                        value: "managed",
                    },
                ],
            })
        ).ok,
        true,
    )
    await h.core.drive.revert(4)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).records.length, 1)
    await h.core.drive.revert(3)
    assert.equal((await h.core.domain.view(SESSION, { presented: false })).records.length, 0)
    // Part 2 has no release operation, but a stored `released` stamp must stay decodable and never revive. Only a stored
    // snapshot can carry one, so the stamp is written into the snapshot an owner produced. The record survives the
    // revert (its author is kept) while the commit that retired it is deleted: the `owner` control arm is revived by
    // exactly that revert, which is what makes the `released` arm discriminate.
    for (const reason of ["owner", "released"] as const) {
        const writer = await enrolled()
        const tail = writer.core.drive.snapshot().clock + 1
        writer.core.drive.append({
            seq: tail,
            message: decodeRow({ id: "msg_retirer", type: "synthetic", text: "retirer", time: { created: tail } }),
        })
        const base = await writer.core.domain.view(SESSION, { presented: false })
        const born = await writer.core.domain.commit(SESSION, {
            base: base.revision,
            author: { kind: "tool-call", messageID: id("msg_tools"), callID: "c1" },
            records: [
                {
                    kind: "replace",
                    id: "kept",
                    field: "text",
                    target: { messageID: id("msg_user") },
                    value: "managed",
                },
            ],
        })
        assert.ok(born.ok)
        const retired = await writer.core.domain.commit(SESSION, {
            base: born.revision,
            author: { kind: "operator" },
            records: [],
            retire: ["kept"],
        })
        assert.ok(retired.ok)
        const snapshot = writer.core.drive.snapshot()
        const core = createFake([], {
            sessionID: SESSION,
            snapshot:
                reason === "owner"
                    ? snapshot
                    : {
                          ...snapshot,
                          entries: snapshot.entries.map((entry) =>
                              entry.retired ? { ...entry, retired: { ...entry.retired, reason } } : entry,
                          ),
                      },
        })
        await enrolled(harness(core)) // an owner on the stored snapshot, so the revert event reaches a real reaction
        assert.equal(
            (await core.domain.view(SESSION, { presented: false })).records.find((record) => record.id === "kept")?.retired?.reason,
            reason,
            "the stamp is stored before the revert",
        )
        await core.drive.revert(tail)
        assert.equal(
            (await core.domain.view(SESSION, { presented: false })).records.find((record) => record.id === "kept")?.retired?.reason,
            reason === "owner" ? undefined : "released",
        )
    }
})

test("T-LIFE: surviving/stale-epoch invoker, session shell and queue pruning without phase close", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.checkpointEpoch = 1
    state.initManagementUsedThisEpoch = true
    state.initControlRecord = {
        messageID: "msg_tools",
        seq: 3,
        source: "tool",
        callID: "c1",
        epoch: 1,
        used: false,
    }
    await writeState(h, state)
    await h.owner.registration.hooks.lifecycle({
        type: "revert",
        sessionID: SESSION,
        boundary: 8,
        deletedAssistantIDs: [],
        droppedSyntheticIDs: [],
    })
    assert.ok(h.owner.sessions.get(SESSION)!.ownerState.initControlRecord)
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.stagedOps = [op(1), op(2)]
    h.dead.add(2)
    await h.owner.registration.hooks.lifecycle({
        type: "retired",
        sessionID: SESSION,
        ids: ["record"],
        reason: "content-changed",
    })
    assert.deepEqual(
        entry.policy!.stagedOps.map((op) => op.seq),
        [1],
    )
    assert.equal(entry.policy!.composedPlan.valid, false)
    state.initControlRecord.epoch = 0
    await writeState(h, state)
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(h.owner.sessions.get(SESSION)!.ownerState.initControlRecord, null)
    assert.equal(h.owner.sessions.get(SESSION)!.ownerState.initManagementUsedThisEpoch, true)
    state.initControlRecord = {
        messageID: "msg_shell",
        seq: 4,
        source: "session",
        epoch: 1,
        used: false,
    }
    await writeState(h, state)
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.ok(h.owner.sessions.get(SESSION)!.ownerState.initControlRecord)
})

test("T-LIFE: a handover and return reset policy only; records, labels and high-water continue", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.blockLabelHighWater = 42
    state.managementCycleCount = 5
    state.activated = true
    state.capacityManagementOccurred = true
    state.resetCount = 4
    state.initManagementUsedThisEpoch = true
    state.accumulationAnchor = 6000
    await writeState(h, state)
    const entry = h.owner.sessions.get(SESSION)!
    const graph = entry.policy!.outputAuthority
    const summaries = entry.policy!.compressSummaries
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.stagedOps = [op(1)]
    entry.policy!.promotedCallIds.add("call")
    entry.policy!.allPromoted = true
    const before = await h.core.domain.view(SESSION, { presented: false })
    // Native compaction is off under an accepted owner. The boundary that owes K-8 a reset is the one a real handover
    // writes and the return keeps (owner, records and template stay). Core emits no event for either, so the reaction
    // under test is the reconcile Core owes after a missed callback.
    const handed = await h.core.drive.handover({}, facts())
    assert.ok(handed)
    assert.equal(await h.core.drive.returned(), true)
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.strictEqual(entry.policy!.outputAuthority, graph)
    assert.notStrictEqual(entry.policy!.compressSummaries, summaries)
    assert.deepEqual(entry.policy!.compressSummaries, [])
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)
    assert.deepEqual(entry.policy!.stagedOps, [])
    assert.equal(entry.policy!.promotedCallIds.size, 0)
    assert.equal(entry.policy!.allPromoted, false)
    const after = await h.core.domain.view(SESSION, { presented: false })
    assert.deepEqual(after.template, before.template)
    assert.deepEqual(
        after.rows.slice(0, before.rows.length).map((row) => row.ordinal),
        before.rows.map((row) => row.ordinal),
        "the rows that existed before keep their ordinals; the boundary and its copies come after them",
    )
    assert.equal(entry.ownerState.compactionProcessedSeq, handed.boundary.seq)
    assert.equal(entry.ownerState.blockLabelHighWater, 42)
    assert.equal(entry.ownerState.managementCycleCount, 5)
    assert.equal(entry.ownerState.resetCount, 4)
    assert.equal(entry.ownerState.activated, true)
    assert.equal(entry.ownerState.accumulationAnchor, null, "R-50: no figure to re-anchor from")
    assert.equal(entry.policy!.accumulationAnchorNeedsReset, true, "v1's deferred re-anchor")
    assert.equal(entry.policy!.accumulationNeedsDerive, false)
    assert.equal(entry.policy!.accumulationCounter, 0)
})

test("T-LIFE: invoker is exact by seq, source class and call ID; capacity phase is not orphan-closed", async () => {
    for (const [source, messageID, seq, callID] of [
        ["tool", "msg_tools", 3, "missing"],
        ["tool", "msg_tools", 2, "c1"],
        ["session", "msg_notice", 5, undefined],
    ] as const) {
        const h = await enrolled()
        const state = createIcmV2State()
        state.initManagementUsedThisEpoch = true
        state.initControlRecord = {
            messageID,
            seq,
            source,
            ...(callID ? { callID } : {}),
            epoch: 0,
            used: false,
        }
        await writeState(h, state)
        const entry = h.owner.sessions.get(SESSION)!
        entry.policy!.contextAwareness.managementPhaseActive = true
        entry.policy!.phaseReason = "capacity-threshold"
        await h.owner.registration.hooks.lifecycle({
            type: "revert",
            sessionID: SESSION,
            boundary: 8,
            deletedAssistantIDs: [],
            droppedSyntheticIDs: [],
        })
        assert.equal(
            entry.ownerState.initControlRecord,
            null,
            `${source}/${messageID}/${seq}/${callID}`,
        )
        assert.equal(entry.ownerState.initManagementUsedThisEpoch, false)
        assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    }
})

test("T-LIFE: set-aside drops the session; handover and return start a fresh entry that keeps block IDs", async () => {
    const h = await enrolled()
    const entry = h.owner.sessions.get(SESSION)!
    const seed = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: seed.revision,
                author: { kind: "operator" },
                records: [
                    {
                        id: "old-block",
                        kind: "carrier",
                        anchor: id("msg_user"),
                        text: "old b5",
                        meta: { blockId: 5 },
                    },
                    {
                        id: "bad-block",
                        kind: "carrier",
                        anchor: id("msg_notice"),
                        text: "not a numeric bN",
                        meta: { blockId: "100" },
                    },
                ],
            })
        ).ok,
        true,
    )
    // Part 2 has no release or reenroll. Leaving ICM is a handover, the owner's set-aside drops the entry, and Core's
    // enroll is the return once owns answers true again. Records are KEPT across all of it, so the block-ID census
    // that bounds the next block ID still sees b5 (and ignores the malformed non-numeric one).
    assert.ok(await h.core.drive.handover({}, facts()))
    assert.equal(h.core.drive.status().mode, "native")
    h.owner.setAside(SESSION)
    assert.equal(entry.policy, null)
    assert.equal(h.owner.sessions.size, 0)
    assert.equal(await h.core.drive.enroll(facts()), true, "owns answers true again, so Core's enroll is the return")
    assert.equal(h.core.drive.status().mode, "managed")
    await h.owner.registration.hooks.preRender(facts())
    assert.notStrictEqual(h.owner.sessions.get(SESSION), entry)
    assert.equal(h.owner.sessions.get(SESSION)?.ownerState.blockLabelHighWater, 5)
    assert.equal(h.owner.sessions.get(SESSION)?.policy?.outputAuthority.nextCompressBlockId, 6)
    assert.doesNotThrow(() => harness().owner.setAside(SESSION), "setting aside a session the owner never held is a no-op")
})

test("T-LIFE: fork remaps K-8, child seq gaps; missed callback repairs by seq, writes only on change", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.checkpointEpoch = 1
    state.initManagementUsedThisEpoch = true
    state.initControlRecord = {
        messageID: "msg_tools",
        seq: 3,
        source: "tool",
        callID: "c1",
        epoch: 1,
        used: false,
    }
    state.importedCompanions = [2, 6]
    await writeState(h, state)
    // Revisions share the durable clock with rows, so the appended rows take the next seqs the clock allows.
    const unsettledSeq = h.core.drive.snapshot().clock + 1, plainSeq = unsettledSeq + 1
    h.core.drive.append({
        seq: unsettledSeq,
        message: decodeRow({
            id: "msg_unsettled",
            type: "assistant",
            agent: "build",
            model: facts().model,
            content: [{ type: "text", text: "unfinished" }],
            time: { created: unsettledSeq },
        }),
    })
    h.core.drive.append(plainRow(plainSeq))
    for (const missed of [false, true]) {
        const forked = h.core.drive.fork({
            sessionID: sid(`ses_child_${missed}`),
            eventID: `evt_fork_${missed}`,
            through: plainSeq,
        })
        const childCore = createFake([], {
            sessionID: forked.event.sessionID,
            snapshot: forked.snapshot,
        })
        const child = harness(childCore)
        await child.owner.register()
        await child.owner.registration.hooks.lifecycle(
            missed ? { type: "reconcile", sessionID: forked.event.sessionID } : forked.event,
        )
        const view = await childCore.domain.view(forked.event.sessionID, { presented: false })
        assert.equal(
            view.rows.some((row) => row.seq === unsettledSeq),
            false,
        )
        assert.equal(
            view.rows.some((row) => row.seq === plainSeq),
            true,
        )
        const mapped = new Map(forked.event.rows).get(id("msg_tools"))
        assert.equal(decodeIcmV2State(view.state).initControlRecord?.messageID, mapped)
        assert.deepEqual(decodeIcmV2State(view.state).importedCompanions, [2, 6])
        const entry = child.owner.sessions.get(forked.event.sessionID)!
        assert.equal(entry.forkRemap, null)
        assert.equal(entry.reconcilePending, false)
        assert.equal(entry.preparedPopulation, null)
        await child.owner.registration.hooks.lifecycle({
            type: "reconcile",
            sessionID: forked.event.sessionID,
        })
        assert.equal(
            (await childCore.domain.view(forked.event.sessionID, { presented: false })).revision,
            view.revision,
        )
    }
})

test("T-LIFE: reconcile missed revert/handover-return, write rejection stays pending without optimistic K-8 install", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.initManagementUsedThisEpoch = true
    state.initControlRecord = {
        messageID: "gone",
        seq: 99,
        source: "tool",
        callID: "gone",
        epoch: 0,
        used: false,
    }
    await writeState(h, state)
    const entry = h.owner.sessions.get(SESSION)!
    let commits = 0
    const context = {
        ...h.core.domain,
        commit: async () => {
            commits++
            return { ok: false as const, rejected: [{ code: "stale-base" as const }] }
        },
    }
    const failing = harness(h.core, { context })
    await failing.owner.register()
    await assert.rejects(
        Promise.resolve(failing.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })),
        IcmV2CommitRejected,
    )
    assert.equal(commits, 2)
    assert.equal(
        failing.owner.sessions.has(SESSION),
        false,
        "cold rejection publishes no partially repaired entry",
    )
    assert.equal(
        decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state)
            .initControlRecord?.messageID,
        "gone",
    )
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(h.owner.sessions.get(SESSION)?.ownerState.initControlRecord, null)
    // A missed handover and return. Core emits no event for either, so the owner's entry is stale by construction; the
    // reconcile Core owes repairs it in place. The return boundary owes K-8 a reset and the same entry is kept.
    const handed = await h.core.drive.handover({}, facts())
    assert.ok(handed)
    assert.equal(await h.core.drive.returned(), true)
    const error = await Promise.resolve(h.owner.registration.hooks
        .lifecycle({ type: "reconcile", sessionID: SESSION }))
        .catch((error: unknown) => error)
    assert.equal(
        error,
        undefined,
        "missed handover-and-return reconciliation succeeds without a callback error",
    )
    assert.strictEqual(h.owner.sessions.get(SESSION), entry)
    assert.equal(entry.ownerState.compactionProcessedSeq, handed.boundary.seq)
})

test("T-LIFE: restart/import never restores transient phases, grants, queue or load population", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.activated = true
    state.blockLabelHighWater = 30
    await writeState(h, state)
    const cold = harness(createFake([], { sessionID: SESSION, snapshot: h.core.drive.snapshot() }))
    await cold.owner.register()
    await cold.owner.registration.hooks.preRender(facts())
    const entry = cold.owner.sessions.get(SESSION)!
    assert.equal(entry.ownerState.blockLabelHighWater, 30)
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)
    assert.equal(entry.policy!.contextAwareness.activated, true)
    assert.equal(entry.policy!.promotedCallIds.size, 0)
    assert.deepEqual(entry.policy!.stagedOps, [])
    assert.equal(entry.preparedPopulation, null)
    assert.equal(entry.population, null)
    assert.equal(entry.queueBasis, null)
    assert.equal(entry.shellResultSpans.size, 0)
})

test("R-S1: copied reading with dropped binding is observed as non-crediting (no arithmetic here)", async () => {
    const h = await enrolled()
    h.core.drive.reading({ assistantMessageID: id("msg_text"), tokens: tokens(100) })
    await h.core.drive.prepared({
        sessionID: SESSION,
        assistantMessageID: id("msg_text"),
        attempt: 1,
        revision: 0,
        boundary: "latest",
        request: {} as never,
    })
    const view = await h.core.domain.view(SESSION, { presented: false })
    await h.core.domain.commit(SESSION, {
        base: view.revision,
        author: { kind: "operator" },
        records: [
            {
                id: "later",
                kind: "replace",
                field: "text",
                target: { messageID: id("msg_user") },
                value: "later",
            },
        ],
    })
    const forked = h.core.drive.fork({
        sessionID: sid("ses_reading_child"),
        eventID: "evt_reading_fork",
        through: 7,
    })
    const child = createFake([], { sessionID: forked.event.sessionID, snapshot: forked.snapshot })
    const readings = await child.domain.readings(forked.event.sessionID, {})
    assert.equal(readings.length, 1)
    assert.equal(readings[0].revision, undefined)
    // R12: the fork reaction no longer re-reads every reading for a debug count.
    let reads = 0
    const reaction = harness(child, {
        context: {
            ...child.domain,
            readings: async (...args) => {
                reads++
                return child.domain.readings(...args)
            },
        },
    })
    await reaction.owner.register()
    await reaction.owner.registration.hooks.lifecycle(forked.event)
    assert.equal(reads, 0)
    assert.equal(reaction.log.filter(([message]) => message === "Reading non-crediting").length, 0)
})

test("M-1: cold restart, fork and reconcile initialize enrollment policy without owns", async () => {
    const cfg = config()
    cfg.contextAwareness.agentOverrides.build = {
        mode: "cyclic",
        accumulationInterval: { optimize: 0 },
    }
    const original = await enrolled(harness(undefined, { cfg, subagent: true }))
    const check = (entry: IcmV2OwnerSession) => {
        assert.equal(entry.policy?.agentName, "build")
        assert.equal(entry.policy?.isSubAgent, true)
        assert.equal(entry.policy?.modelId, facts().model.id)
        assert.equal(entry.policy?.enrolledContextAwareness?.configuredMode, "cyclic")
        assert.equal(entry.policy?.enrolledContextAwareness?.accumulationInterval.optimize, 0)
    }
    const cold = harness(
        createFake([], { sessionID: SESSION, snapshot: original.core.drive.snapshot() }),
        { cfg, subagent: true },
    )
    await cold.owner.register()
    // Already Core-owned: owns() is deliberately never called.
    await cold.owner.registration.hooks.preRender(facts())
    check(cold.owner.sessions.get(SESSION)!)
    await cold.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    await cold.owner.registration.hooks.preRender(facts())
    check(cold.owner.sessions.get(SESSION)!)
    const forked = original.core.drive.fork({
        sessionID: sid("ses_identity"),
        eventID: "evt_identity",
        through: 7,
    })
    const child = harness(
        createFake([], { sessionID: forked.event.sessionID, snapshot: forked.snapshot }),
        { cfg, subagent: true },
    )
    await child.owner.register()
    await child.owner.registration.hooks.lifecycle(forked.event)
    await child.owner.registration.hooks.preRender({
        ...facts(),
        sessionID: forked.event.sessionID,
    })
    check(child.owner.sessions.get(forked.event.sessionID)!)
})

test("M-2: lifecycle uses fresh K-8 values as well as the fresh CAS base", async () => {
    const h = await enrolled()
    const newer = createIcmV2State()
    newer.blockLabelHighWater = 80
    newer.managementCycleCount = 13
    newer.initManagementUsedThisEpoch = true
    newer.initControlRecord = {
        messageID: "gone",
        seq: 99,
        source: "tool",
        callID: "gone",
        epoch: 0,
        used: false,
    }
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "operator" },
                records: [],
                state: encodeIcmV2State(newer),
            })
        ).ok,
        true,
    )
    // No import/reload: memory deliberately remains stale.
    assert.equal(h.owner.sessions.get(SESSION)!.ownerState.blockLabelHighWater, 0)
    await h.owner.registration.hooks.lifecycle({
        type: "revert",
        sessionID: SESSION,
        boundary: 100,
        deletedAssistantIDs: [],
        droppedSyntheticIDs: [],
    })
    const state = decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state)
    assert.equal(state.blockLabelHighWater, 80)
    assert.equal(state.managementCycleCount, 13)
    assert.equal(state.initControlRecord, null)
})

test("M-3/S-1: proposed in-place reconcile retains phase/grants/policy and rebuilds kept queue gates", async () => {
    const h = await enrolled()
    const entry = h.owner.sessions.get(SESSION)!
    const policy = entry.policy!
    policy.contextAwareness.managementPhaseActive = true
    policy.phaseReason = "capacity-threshold"
    policy.promotedCallIds.add("call_1")
    policy.stagedOps = [op(1), op(2)]
    policy.stagedPrimaryTargets = new Set(["call_1", "call_2"])
    h.dead.add(2)
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.strictEqual(h.owner.sessions.get(SESSION), entry)
    assert.strictEqual(entry.policy, policy)
    assert.equal(policy.contextAwareness.managementPhaseActive, true)
    assert.equal(policy.phaseReason, "capacity-threshold")
    assert.equal(policy.promotedCallIds.has("call_1"), true)
    assert.ok(policy.enrolledContextAwareness)
    assert.deepEqual(
        policy.stagedOps.map((op) => op.seq),
        [1],
    )
    assert.deepEqual([...policy.stagedPrimaryTargets], ["call_1"])
    assert.equal(policy.composedPlan.valid, false)
    assert.deepEqual(h.dropped, [1])
})

test("M2a/M2b merge: a policy read installs template facts without clobbering unsaved policy or block high-water", async () => {
    const h = await enrolled()
    const entry = h.owner.sessions.get(SESSION)!
    const policy = entry.policy!
    const held = structuredClone(entry.ownerState)
    policy.resetNoticeShown = !held.resetNoticeShown
    policy.stats.manageTokenCounter++
    const liveStats = structuredClone(policy.stats)
    policy.accumulationAnchor = 900
    policy.accumulationCounter = 30
    policy.outputAuthority.nextCompressBlockId = 77
    const view = await h.core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const next = {
        ...held,
        resetCount: held.resetCount + 1,
        blockLabelHighWater: 9,
        accumulationAnchor: 4000,
        stats: { manageTokenCounter: 17, totalManageTokens: 81 },
        labelTemplateBase: view.revision,
        labelTemplateHash: "merged-template-fact",
    }
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "operator" },
                records: [],
                state: encodeIcmV2State(next),
            })
        ).ok,
        true,
    )
    const { readPolicyView } = await import("../lib/host/v2/policy-view")
    const read = await readPolicyView(h.core.domain, SESSION, entry, defaultConfig, {
        info() {},
        debug() {},
        warn() {},
        error() {},
    } as any)
    assert.deepEqual(entry.ownerState, next, "the durable template, stats and anchor facts coexist")
    assert.equal(policy.resetCount, next.resetCount, "unchanged held history follows the new read")
    assert.equal(policy.resetNoticeShown, !held.resetNoticeShown, "the unsaved receipt latch stays")
    assert.deepEqual(policy.stats, liveStats, "unsaved kernel totals are not overwritten")
    assert.equal(policy.accumulationAnchor, 900)
    assert.equal(policy.accumulationCounter, 30)
    assert.strictEqual(policy.outputAuthority, read.basis.policyGraph.graph)
    assert.equal(policy.outputAuthority.nextCompressBlockId, 77, "an unsaved allocation is not reused")
})

test("M-4/S-2: compact used:true orphan closes despite an unchanged latch and announces all queue loss", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.initManagementUsedThisEpoch = true
    state.initControlRecord = {
        messageID: "gone",
        seq: 99,
        source: "tool",
        callID: "gone",
        epoch: 0,
        used: true,
    }
    await writeState(h, state)
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.resolvedMode = "compact"
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.phaseReason = "optimization-checkpoint"
    entry.policy!.stagedOps = [op(1), op(2)]
    h.dead.add(2)
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.equal(entry.ownerState.initManagementUsedThisEpoch, true)
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, false)
    assert.deepEqual(entry.policy!.stagedOps, [])
    assert.deepEqual(h.dropped, [2])
})

test("S-4: rejected template commits remain unchecked but never skip M2 preRender", async () => {
    const original = await enrolled()
    const cfg = config()
    cfg.tools.compress.permission = "deny"
    let calls = 0
    let rejected = 0
    const h = harness(original.core, {
        cfg,
        context: {
            ...original.core.domain,
            commit: async () => {
                rejected++
                return { ok: false, rejected: [{ code: "stale-base" }] }
            },
        },
        hooks: {
            preRender: async () => {
                calls++
            },
        },
    })
    await h.owner.register()
    for (let i = 0; i < 2; i++) {
        const failure = await Promise.resolve(h.owner.registration.hooks
            .preRender(facts()))
            .catch((error: unknown) => error)
        assert.equal(failure, undefined, "a template rejection never aborts M2 request work")
    }
    assert.equal(calls, 2)
    assert.equal(rejected, 2)
    assert.equal(
        h.log.filter(([message]) => message.startsWith("ICM label commit rejected")).length,
        2,
    )
})

test("S-3 bounded repair: rejected return-boundary state write does not install its local reset", async () => {
    const h = await enrolled()
    // Native compaction is off under an accepted owner: the boundary that owes K-8 a reset is a real handover's, kept
    // by the return. Core emits no event for it, so the reaction under test is the reconcile Core owes.
    assert.ok(await h.core.drive.handover({}, facts()))
    assert.equal(await h.core.drive.returned(), true)
    const failing = harness(h.core, {
        context: {
            ...h.core.domain,
            commit: async () => ({ ok: false, rejected: [{ code: "stale-base" }] }),
        },
    })
    await failing.owner.register()
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.contextAwareness.managementPhaseActive = true
    entry.policy!.stagedOps = [op(1)]
    failing.owner.sessions.set(SESSION, entry)
    await assert.rejects(
        Promise.resolve(failing.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })),
        IcmV2CommitRejected,
    )
    assert.equal(entry.policy!.contextAwareness.managementPhaseActive, true)
    assert.equal(entry.policy!.stagedOps.length, 1)
    assert.equal(entry.reconcilePending, true)
    // Recovery through Core's following reconcile is covered in host-v2-compaction.test.ts.
})

test("N-3: revert after a missed fork callback still repairs the surviving invoker by seq", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.initManagementUsedThisEpoch = true
    state.initControlRecord = {
        messageID: "msg_tools",
        seq: 3,
        source: "tool",
        callID: "c1",
        epoch: 0,
        used: false,
    }
    await writeState(h, state)
    const forked = h.core.drive.fork({
        sessionID: sid("ses_revert_fork"),
        eventID: "evt_revert_fork",
        through: 7,
    })
    const child = harness(
        createFake([], { sessionID: forked.event.sessionID, snapshot: forked.snapshot }),
    )
    await child.owner.register()
    // No fork callback and no first preRender before this revert reaction.
    await child.owner.registration.hooks.lifecycle({
        type: "revert",
        sessionID: forked.event.sessionID,
        boundary: 8,
        deletedAssistantIDs: [],
        droppedSyntheticIDs: [],
    })
    const entry = child.owner.sessions.get(forked.event.sessionID)!
    assert.equal(
        entry.ownerState.initControlRecord?.messageID,
        new Map(forked.event.rows).get(id("msg_tools")),
    )
    assert.equal(entry.ownerState.initManagementUsedThisEpoch, true)
})

test("N-5: policy stats and owner-state epoch totals are detached", async () => {
    const h = await enrolled()
    const state = createIcmV2State()
    state.stats.epochTotals = { test: { manageTokenCounter: 1, totalManageTokens: 2 } }
    await writeState(h, state)
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.stats.epochTotals!.test.manageTokenCounter = 99
    assert.equal(entry.ownerState.stats.epochTotals!.test.manageTokenCounter, 1)
})

test("R-1: per-session lifecycle serialization and no duplicate preRender reconcile", async () => {
    let unblock!: () => void
    const blocked = new Promise<void>((resolve) => {
        unblock = resolve
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
        entered = resolve
    })
    let probes = 0
    let preRenders = 0
    const h = await enrolled(
        harness(undefined, {
            hooks: {
                preRender: async () => {
                    preRenders++
                },
            },
            operationSurvives: async () => {
                probes++
                entered()
                await blocked
                return true
            },
        }),
    )
    preRenders = 0
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.stagedOps = [op(1)]
    const first = h.owner.registration.hooks.lifecycle({
        type: "retired",
        sessionID: SESSION,
        ids: [],
        reason: "content-changed",
    })
    await started
    assert.equal(entry.reconcilePending, false, "in flight is not failed")
    const second = h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(probes, 1, "the second reaction waits for the first")
    await h.owner.registration.hooks.preRender(facts())
    assert.equal(preRenders, 1, "ordinary M2 work continues without another local reconcile")
    assert.equal(probes, 1)
    unblock()
    await Promise.all([first, second])
    assert.equal(probes, 2)
    assert.equal(entry.reconcilePending, false)
})

// A one-shot await gate over the existing harness, not a second lifecycle lane. It holds the
// reaction's first view read after arming (lifecycle react's captured head) once that read has
// returned its revision and state, before the reaction decodes or publishes from it. The tests'
// own direct reads use core.domain, not this gate. (The reaction no longer reads context.readings:
// the debug-only non-crediting census was removed as a useless mechanism, R12.)
function r62ViewGate(core: ReturnType<typeof createFake>) {
    let entered!: () => void, resume!: () => void, armed = false
    const reached = new Promise<void>((resolve) => { entered = resolve })
    const held = new Promise<void>((resolve) => { resume = resolve })
    const context: ContextDomain = {
        ...core.domain,
        async view(...args) {
            const view = await core.domain.view(...args)
            if (armed) { armed = false; entered(); await held }
            return view
        },
    }
    return { context, reached, resume, arm: () => { armed = true } }
}

for (const newer of [false, true]) test(`R62: no-write reconcile ${newer ? "preserves a newer Core-reader adoption" : "adopts an unchanged captured head"}`, async (t) => {
    const core = createFake(nativeRows(), { sessionID: SESSION }), gate = r62ViewGate(core)
    const h = await enrolled(harness(core, { context: gate.context }))
    const entry = h.owner.sessions.get(SESSION)!, before = await core.domain.view(SESSION, { presented: false })
    // Opaque history markers, not a claimed management application or arithmetic epoch.
    const marker = { ...entry.ownerState, checkpointEpoch: entry.ownerState.checkpointEpoch + 1,
        stats: { ...entry.ownerState.stats, totalManageTokens: entry.ownerState.stats.totalManageTokens + 17 } }
    const write = () => commitIcmV2State(gate.context, SESSION, { base: before.revision, author: { kind: "operator" }, state: marker })
    let accepted: Awaited<ReturnType<typeof write>> | undefined
    if (!newer) { accepted = await write(); assert.ok(accepted.ok) }
    gate.arm()
    const pending = h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    await gate.reached // react has already captured its view; it decodes only after resume.
    try {
        if (newer) {
            accepted = await write()
            assert.ok(accepted.ok)
            const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
            await readPolicyView(gate.context, SESSION, entry, config(), logger)
            // The actual exported K8 policy restorer; no hand-written revision/stat adoption.
            entry.policy = restorePolicyHistory(entry.ownerState, SESSION)
            assert.equal(entry.latestViewRevision, accepted.revision)
            assert.equal(entry.policy.checkpointEpoch, marker.checkpointEpoch)
            assert.equal(entry.policy.stats.totalManageTokens, marker.stats.totalManageTokens)
        }
    } finally { gate.resume() }
    const [reaction] = await Promise.allSettled([pending])
    const durable = await core.domain.view(SESSION, { presented: false })
    const saved = decodeIcmV2State(durable.state)
    const actual = { revision: entry.latestViewRevision, checkpoint: entry.ownerState.checkpointEpoch,
        total: entry.ownerState.stats.totalManageTokens, policyCheckpoint: entry.policy!.checkpointEpoch,
        policyTotal: entry.policy!.stats.totalManageTokens }
    const expected = { revision: durable.revision, checkpoint: saved.checkpointEpoch,
        total: saved.stats.totalManageTokens, policyCheckpoint: saved.checkpointEpoch,
        policyTotal: saved.stats.totalManageTokens }
    t.diagnostic(JSON.stringify({ newer, reaction, actual, expected }))
    assert.ok(accepted?.ok)
    assert.equal(durable.revision, accepted.revision, "the held reaction must remain state-write-free")
    assert.equal(saved.checkpointEpoch, marker.checkpointEpoch)
    if (!newer) assert.equal(reaction.status, "fulfilled", "an unchanged head remains adoptable")
    assert.deepEqual(actual, expected, "an old no-write continuation must not roll back accepted Core-derived state")
})

// Part 2 has no release: leaving ICM is a handover, and the owner's set-aside (assembly's answer to Core's handed-over
// refusal, or the preRender W-1 check) is what drops the entry the held reaction still points at.
for (const mode of ["set-aside", "dispose"] as const) test(`R62: ${mode} during a held no-write reconcile cannot republish`, async (t) => {
    const core = createFake(nativeRows(), { sessionID: SESSION }), gate = r62ViewGate(core)
    const h = await enrolled(harness(core, { context: gate.context }))
    gate.arm()
    const pending = h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    await gate.reached
    const invalidations = h.invalidations.length
    const stopping = mode === "set-aside"
        ? (async () => {
            assert.ok(await core.drive.handover({}, facts()))
            h.owner.setAside(SESSION)
        })()
        : h.registrationHandle.dispose()
    let native = false
    try {
        await new Promise<void>((resolve) => setImmediate(resolve))
        native = core.drive.status().mode === "native"
    } finally { gate.resume() }
    const results = await Promise.allSettled([pending, stopping])
    const published = h.invalidations.length - invalidations
    t.diagnostic(JSON.stringify({ mode, native, results, published, retained: h.owner.sessions.has(SESSION) }))
    if (mode === "set-aside") assert.equal(native, true, "the real Core handover precedes resuming the old read")
    assert.equal(results[1].status, "fulfilled")
    assert.equal(h.owner.sessions.has(SESSION), false)
    assert.equal(published, 0, "even publication subsequently erased by set-aside/disposal is forbidden")
})

test("R-3: queue staging during a lifecycle reader await is preserved by identity", async () => {
    let unblock!: () => void
    const blocked = new Promise<void>((resolve) => {
        unblock = resolve
    })
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
        entered = resolve
    })
    const h = await enrolled(
        harness(undefined, {
            operationSurvives: async () => {
                entered()
                await blocked
                return false
            },
        }),
    )
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.stagedOps = [op(1)]
    const pending = h.owner.registration.hooks.lifecycle({
        type: "retired",
        sessionID: SESSION,
        ids: [],
        reason: "content-changed",
    })
    await started
    const newer = op(2)
    entry.policy!.stagedOps = [...entry.policy!.stagedOps, newer]
    unblock()
    await pending
    assert.deepEqual(entry.policy!.stagedOps, [newer])
    assert.strictEqual(entry.policy!.stagedOps[0], newer)
    assert.deepEqual([...entry.policy!.stagedPrimaryTargets], ["call_2"])
    assert.deepEqual(h.dropped, [1])
})

test("C0 v0.20: fork reaction receives whole units or none when an anchor is reopened", async () => {
    const h = await enrolled(
        harness(createFake([...nativeRows(), plainRow(20)], { sessionID: SESSION })),
    )
    const view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "operator" },
                records: [
                    { kind: "carrier", id: "unit", anchor: id("msg_text"), text: "summary" },
                    { kind: "omit", id: "unit-omit", intervals: [{ lo: 0, hi: 0 }], unit: "unit" },
                    { kind: "carrier", id: "unrelated", anchor: id("msg_user"), text: "other" },
                ],
            })
        ).ok,
        true,
    )
    for (const reopened of [false, true]) {
        if (reopened) h.core.drive.reopen(id("msg_text"))
        const childID = sid(`ses_atomic_${reopened}`)
        const forked = h.core.drive.fork({
            sessionID: childID,
            eventID: `evt_atomic_${reopened}`,
            through: 20,
        })
        const child = harness(createFake([], { sessionID: childID, snapshot: forked.snapshot }))
        await child.owner.register()
        await child.owner.registration.hooks.lifecycle(forked.event)
        const current = await child.core.domain.view(childID, { presented: false })
        assert.deepEqual(
            current.records.map((record) => record.id).sort(),
            reopened ? ["unrelated"] : ["unit", "unit-omit", "unrelated"],
        )
        assert.equal(
            current.rows.some((entry) => entry.seq === row("msg_text").seq),
            !reopened,
        )
        assert.deepEqual(child.restored, [childID]) // actual reaction, stub reader as commissioned
    }
})

test("C0 v0.20 U-1: reconcile reads permanent unit retirement metadata, never expects owner stamps to revive", async () => {
    const observations: string[][] = []
    const h = await enrolled(
        harness(createFake([...nativeRows(), plainRow(20)], { sessionID: SESSION }), {
            operationSurvives: async (_op, view) => {
                observations.push(
                    view.records
                        .filter((record) => record.retired?.reason === "content-changed")
                        .map((record) => record.id)
                        .sort(),
                )
                return view.records.some((record) => record.id === "unit-omit" && !record.retired)
            },
        }),
    )
    let view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "tool-call", messageID: id("msg_tools"), callID: "c1" },
                records: [
                    { kind: "carrier", id: "unit", anchor: id("msg_user"), text: "summary" },
                    { kind: "omit", id: "unit-omit", intervals: [{ lo: 0, hi: 0 }], unit: "unit" },
                ],
            })
        ).ok,
        true,
    )
    view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(
        (
            await h.core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "operator" },
                records: [],
                retire: ["unit"],
            })
        ).ok,
        true,
    )
    view = await h.core.domain.view(SESSION, { presented: false })
    assert.equal(view.records.find((record) => record.id === "unit")?.retired?.reason, "owner")
    assert.equal(view.records.find((record) => record.id === "unit-omit")?.retired, undefined)
    const entry = h.owner.sessions.get(SESSION)!
    entry.policy!.stagedOps = [op(1)]
    await h.core.drive.retire(["unit-omit"])
    assert.deepEqual(entry.policy!.stagedOps, [])
    await h.core.drive.revert(20) // removes the owner-retiring author, not permanent Core retirement
    entry.policy!.stagedOps = [op(2)]
    await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    assert.deepEqual(entry.policy!.stagedOps, [])
    assert.deepEqual(observations, [
        ["unit", "unit-omit"],
        ["unit", "unit-omit"],
    ])
    assert.deepEqual(h.dropped, [1, 1])
    assert.deepEqual(
        (await h.core.domain.view(SESSION, { presented: false })).records.map(
            (record) => record.retired?.reason,
        ),
        ["content-changed", "content-changed"],
    )
})
