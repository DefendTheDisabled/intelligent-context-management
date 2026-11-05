// Author: Partner-GPT 2026-11-01T00:14-05:00
// Edited by: Associate-GPT 2026-11-04T15:56-06:00 — execute real Part 2 handover/return/status inputs without a removed API cast.
// Deliberately lib-dependent, commit-only half of A1. Never imported by the expected producer.
import assert from "node:assert/strict"
import { createFake } from "../../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow, facts, template } from "../../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../../lib/host/v2/capability"
import { createIcmV2SessionState } from "../../lib/host/v2/session-state"
import { defaultConfig } from "../../lib/config"
import { readPolicyView, type RecordsSession } from "../../lib/host/v2/policy-view"
import { recordsToolBridge } from "../../lib/host/v2/records/tool-bridge"
import { commitFinishedGraph } from "../../lib/host/v2/records/compile"
import { loadIcmV2State } from "../../lib/host/v2/loaded-state"
import { restorePolicyHistory } from "../../lib/host/v2/lifecycle"
import { commitLabelTemplate, icmLabelTemplate } from "../../lib/host/v2/labels"
import { setHostToolBinding, V2_HOST_BINDING } from "../../lib/host/tool-binding"
import { handlePromote } from "../../lib/commands/promote"
import { handleSweepCommand } from "../../lib/commands/sweep"
import { createCompressTool } from "../../lib/tools/compress"
import { createPruneTool } from "../../lib/tools/prune"
import { createDistillTool } from "../../lib/tools/distill"
import { createExecuteTool } from "../../lib/tools/execute"
import {
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "../ordinary-epoch-fixture"
import { recordTestPolicy } from "../host-v2-record-test-policy"
import type { CaseSpec } from "./icm3-a1-spec"
import { forkInput, v2Form } from "./icm3-a1-v2"

const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession: () => logger }
const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }

/** Stable test names change opaque record IDs only, including every reference to those IDs. */
function stableCommit(input: any, name: string, names: Map<string, string>, next: () => number) {
    const out = structuredClone(input)
    for (const record of out.records ?? [])
        names.set(
            record.id,
            record.kind === "carrier"
                ? `a1_${name}_b${record.meta.blockId}`
                : `a1_${name}_r${next()}`,
        )
    const rename = (value: any): any =>
        typeof value === "string"
            ? (names.get(value) ?? value)
            : Array.isArray(value)
              ? value.map(rename)
              : value && typeof value === "object"
                ? Object.fromEntries(
                      Object.entries(value).map(([key, item]) => [
                          key,
                          key === "meta" || key === "value" || key === "text" ? item : rename(item),
                      ]),
                  )
                : value
    return rename(out)
}

export interface CompiledSpec {
    /** Decoded fixture data: initial AND every append, never a managed/expected body. */
    rows: { seq: number; message: ReturnType<typeof decodeRow> }[]
    initialIDs: string[]
    steps: Record<string, any>[]
    /** Zero-based index of the emitted present step. */
    observations: Map<string, number>
}

/** Actual ICM produces ONLY step inputs. It never supplies expected rows/labels/views. */
export async function compileSpec(spec: CaseSpec, stableIDs = true): Promise<CompiledSpec> {
    assert.equal(
        process.env.ICM_TEST_XDG_ISOLATED,
        "1",
        "A1 requires --import tsx --import ./tests/xdg-isolate.mjs",
    )
    assert.notEqual(spec.pendingM1f, true, `${spec.name}: director has not released this M1f input`)
    const restoreBinding = setHostToolBinding(V2_HOST_BINDING)
    let currentAction: { index: number; op: string } | undefined
    try {
        const form = v2Form(spec)
        const rows = form.all.map((row) => ({ seq: row.seq, message: decodeRow(row.message) }))
        const initialIDs = form.initial.map((row) => row.message.id as string)
        const byID = new Map(rows.map((row) => [row.message.id as string, row]))
        let sessionID: typeof SESSION = SESSION
        let fake = createFake(
            rows.filter((row) => initialIDs.includes(row.message.id)),
            { sessionID },
        )
        let slot = createIcmV2SessionState() as RecordsSession
        const config = structuredClone(defaultConfig)
        config.manageNotification = "off"
        config.contextAwareness.stepProtection = 0
        config.stepProtection.enabled = false
        config.tools.settings.appliedCallPlaceholders = spec.placeholders === true
        config.tools.settings.protectedTools = []
        config.tools.compress.protectedTools = []
        if (spec.emit === false) config.tools.compress.permission = "deny"
        config.commands.protectedTools = []
        config.protectedFilePatterns = []
        const steps: Record<string, any>[] = [],
            names = new Map<string, string>()
        const observations = new Map<string, number>()
        let sequence = 0

        // The closures follow the current fake after a cold restart or Core fork.
        // The stable names change opaque IDs only; no semantic product is invented.
        const core: any = {
            view: (...args: Parameters<typeof fake.domain.view>) => fake.domain.view(...args),
            bodies: (...args: Parameters<typeof fake.domain.bodies>) => fake.domain.bodies(...args),
            async commit(session: any, input: any) {
                const stable = stableIDs
                    ? stableCommit(input, spec.name, names, () => ++sequence)
                    : input
                const result = await fake.domain.commit(session, stable)
                steps.push({ op: "commit", input: stable })
                assert.equal(
                    result.ok,
                    true,
                    `${spec.name}: actual ICM commit refused: ${JSON.stringify(result)}`,
                )
                return result
            },
        }
        const register = async () => {
            await fake.domain.register({
                ...FOUNDATION_OWNER,
                labels: template, // The emitted C0 file has ONE global initial template (emit=true).
                owns: async () => true,
            })
        }
        await register()
        if (spec.enroll !== false) assert.equal(await fake.drive.enroll(facts(0, sessionID)), true)
        if (spec.emit === false) {
            const view = await fake.domain.view(sessionID, { presented: false, boundary: "latest" })
            slot.ownerState = (await loadIcmV2State(core, sessionID, view)).state
            const configured = await commitLabelTemplate(
                core,
                sessionID,
                view,
                icmLabelTemplate(config),
                slot,
            )
            assert.equal(
                configured?.ok,
                true,
                `${spec.name}: label denial requires an explicit configuration commit`,
            )
        }

        // Cold restoration uses ONLY the real record/state readers. No graph/journal
        // transplant, fork remap, or copied old SessionState survives this operation.
        const reload = async () => {
            slot = createIcmV2SessionState() as RecordsSession
            const view = await fake.domain.view(sessionID, {
                presented: false,
                boundary: "latest",
                bodies: true,
            })
            slot.ownerState = (await loadIcmV2State(core, sessionID, view)).state
            slot.policy = restorePolicyHistory(slot.ownerState, sessionID)
            await readPolicyView(core, sessionID, slot, config, logger)
        }
        const prime = async () => {
            if (!slot.policy) await reload()
            const state = slot.policy!
            Object.assign(state, {
                sessionId: sessionID,
                agentName: "build",
                modelContextLimit: 20_000,
                modelInputLimit: 20_000,
            })
            Object.assign(state.contextAwareness, {
                activated: true,
                managementPhaseActive: true,
                lastTokenCount: 10_000,
                usableCapacity: 20_000,
            })
            const view = await readPolicyView(core, sessionID, slot, config, logger)
            await establishExactOwningCurrency(
                state,
                view.rawMessages
                    .filter((row) => row.info.role === "assistant")
                    .map((row) => row.info.id),
                identity,
            )
            const reading = view.rawMessages.findLast(
                (row) => row.info.role === "assistant" && row.info.tokens !== undefined,
            )
            assert.ok(
                reading,
                `${spec.name}: an actual management application needs a stored usage reading`,
            )
            establishExactAcceptedReading(state, reading, identity)
            return view
        }
        const bridge = recordsToolBridge(core, () => slot, config, logger, {
            ...recordTestPolicy, // Fixture-only select + whole-view non-accounting valueApplication.
            revalue: async () => ({ state: slot.ownerState, delta: { total: 0, pre: 0, post: 0 } }),
        })
        const client: any = {
            session: {
                messages: async () => {
                    throw new Error("v2 compiler read escaped Core")
                },
                prompt: async () => {},
            },
            tui: { showToast: async () => {} },
        }
        const ctx: any = {
            client,
            getState: () => slot.policy!,
            config,
            logger,
            workingDirectory: "",
            ...bridge,
        }
        const realOperations = form.actions.some((action) =>
            ["stage", "execute", "sweep", "promote"].includes(action.op),
        )

        for (const [index, action] of form.actions.entries()) {
            currentAction = { index, op: action.op }
            const label = `${spec.name}/${index}:${action.op}`
            if (action.op === "stage") {
                await prime()
                const state = slot.policy!
                assert.equal(
                    state.stagedOps.length,
                    0,
                    `${label}: this instrument's authored stage must begin with an empty queue`,
                )
                const before = steps.length
                const factory =
                    action.tool === "prune"
                        ? createPruneTool
                        : action.tool === "compress"
                          ? createCompressTool
                          : createDistillTool
                let threw = false,
                    error: unknown
                try {
                    await factory(ctx).execute(structuredClone(action.args), {
                        sessionID,
                        ...action.at,
                    } as any)
                } catch (cause) {
                    threw = true
                    error = cause
                }
                // OUTSIDE the handler catch. Unsupported forms can return diagnostics
                // instead of throwing; rejection is no staged management, not JS syntax.
                assert.equal(steps.length, before, `${label}: a stage must not commit Core records`)
                if (action.rejects)
                    assert.equal(
                        state.stagedOps.length,
                        0,
                        `${label}: expected rejection unexpectedly staged management`,
                    )
                else {
                    if (threw) throw error
                    assert.ok(
                        state.stagedOps.length > 0,
                        `${label}: accepted stage left no staged management`,
                    )
                }
            } else if (action.op === "execute") {
                await prime()
                assert.ok(
                    slot.policy!.stagedOps.length > 0,
                    `${label}: authored execute has no staged operation`,
                )
                const before = steps.length
                await createExecuteTool(ctx).execute({}, { sessionID, ...action.at } as any)
                assert.equal(
                    slot.policy!.stagedOps.length,
                    0,
                    `${label}: execute failed to apply its queue`,
                )
                assert.ok(steps.length > before, `${label}: execute produced no actual Core commit`)
            } else if (action.op === "promote") {
                const fresh = await prime()
                const result = await handlePromote({
                    client,
                    state: slot.policy!,
                    config,
                    logger,
                    sessionId: sessionID,
                    messages: fresh.rawMessages,
                    args: action.refs,
                })
                assert.equal(result.success, true, `${label}: ${result.message}`)
            } else if (action.op === "sweep") {
                const fresh = await prime()
                const state = slot.policy!
                // Retained sweep selects/validates/authors its REAL after-part graph.
                // Its legacy save is isolated by the mandatory preload, never read as
                // expected state. The Core compilation uses the original fresh basis.
                await handleSweepCommand({
                    client: {
                        ...client,
                        session: {
                            ...client.session,
                            messages: async () => ({ data: fresh.rawMessages }),
                        },
                    },
                    state,
                    config,
                    logger,
                    sessionId: sessionID,
                    messages: fresh.rawMessages,
                    args: action.args,
                    workingDirectory: "",
                })
                const before = steps.length
                const finished = await commitFinishedGraph(
                    core,
                    sessionID,
                    slot,
                    fresh.basis,
                    {
                        graph: state.outputAuthority,
                        regions: state.manage.regionRevisions,
                        state: { ...slot.ownerState, stats: structuredClone(state.stats) },
                    },
                    { kind: "operator" },
                    {
                        revalue: async () => ({
                            state: slot.ownerState,
                            delta: { total: 0, pre: 0, post: 0 },
                        }),
                    },
                )
                assert.equal(
                    finished.result.ok,
                    true,
                    `${label}: compiler refused the actual retained sweep`,
                )
                assert.ok(
                    steps.slice(before).some((step) => step.input.records.length > 0),
                    `${label}: sweep produced no record effects`,
                )
            } else if (action.op === "append") {
                const row = byID.get(action.row.message.id)
                assert.ok(row, `${label}: append is missing its transformed raw v2 row`)
                fake.drive.append(row)
                steps.push({ op: "append", id: row.message.id })
            } else if (action.op === "revert") {
                await fake.drive.revert(action.seq)
                steps.push({ op: "revert", boundary: action.seq })
                if (realOperations) await reload()
            } else if (action.op === "restart") {
                fake = createFake([], {
                    sessionID,
                    snapshot: structuredClone(fake.drive.snapshot()),
                })
                await register()
                steps.push({ op: "restart" })
                if (realOperations) await reload()
            } else if (action.op === "fork") {
                const input = forkInput(spec.name, action.target, fake.drive.snapshot().rows)
                const fork = fake.drive.fork({
                    ...input,
                    sessionID: input.sessionID as typeof SESSION,
                })
                sessionID = input.sessionID as typeof SESSION
                fake = createFake([], { sessionID, snapshot: structuredClone(fork.snapshot) })
                await register()
                steps.push({ op: "fork", input })
                await reload() // actual reader remaps opaque authored metadata from Core's seq correspondence
            } else if (action.op === "observe") {
                assert.ok(!observations.has(action.key), `${label}: duplicate observation key`)
                observations.set(action.key, steps.length)
                steps.push({
                    op: "present",
                    ...(action.boundary === undefined ? {} : { boundary: action.boundary }),
                    ...(action.population === undefined ? {} : { population: action.population }),
                })
            } else {
                assert.equal(
                    spec.oracle,
                    "contract-only",
                    `${label}: supplied Core steps cannot certify v1 parity`,
                )
                const step = structuredClone(action.step)
                assert.ok(
                    !("expect" in step) && !("expected" in step),
                    `${label}: old output golden on the input path`,
                )
                if (step.op === "commit") {
                    const before = await fake.domain.view(sessionID, {
                        presented: false,
                        bodies: true,
                    })
                    const input = {
                        ...step.input,
                        base: step.base ?? step.input.base ?? before.revision,
                    }
                    // Unlike compiler products, supplied contract inputs are NOT renamed.
                    const result = await (
                        step.caller ? fake.asOwner(step.caller) : fake.domain
                    ).commit(sessionID, input)
                    if (step.expectCodes) {
                        assert.equal(
                            result.ok,
                            false,
                            `${label}: accepted a declared Core negative`,
                        )
                        if (!result.ok)
                            assert.deepEqual(
                                [...new Set(result.rejected.map((item) => item.code))].sort(),
                                [...step.expectCodes].sort(),
                                `${label}: Core negative codes`,
                            )
                        assert.deepEqual(
                            await fake.domain.view(sessionID, { presented: false, bodies: true }),
                            before,
                            `${label}: Core rejection had side effects`,
                        )
                    } else
                        assert.equal(
                            result.ok,
                            true,
                            `${label}: supplied Core contract refused: ${JSON.stringify(result)}`,
                        )
                } else if (step.op === "bind") {
                    const settled = fake.drive
                        .snapshot()
                        .rows.findLast(
                            (row) =>
                                row.message.type !== "assistant" ||
                                row.message.time.completed !== undefined,
                        )
                    assert.equal(
                        settled?.message.id,
                        step.id,
                        `${label}: bind must assert, not override, R-C4`,
                    )
                } else if (step.op === "view") {
                    await fake.domain.view(sessionID, {
                        presented: step.presented ?? false,
                        bodies: step.bodies,
                        boundary: step.boundary,
                    })
                } else if (step.op === "preRender") {
                    await fake.drive.preRender({
                        ...facts(0, sessionID),
                        ...(step.notices ? { notices: step.notices } : {}),
                    })
                } else if (step.op === "handover") {
                    assert.ok(
                        await fake.drive.handover(step.input),
                        `${label}: real handover must materialize a boundary`,
                    )
                } else if (step.op === "return") {
                    assert.equal(
                        await fake.drive.returned(),
                        true,
                        `${label}: real return required`,
                    )
                    if (realOperations) await reload()
                } else if (step.op === "status") {
                    fake.drive.status()
                } else throw new Error(`${label}: unsupported explicit Core input ${step.op}`)
                steps.push(step) // preserve declarative expectCodes; never derive them from the result
            }
        }
        return { rows, initialIDs, steps, observations }
    } catch (error) {
        if (error && typeof error === "object")
            Object.assign(error, { a1Case: spec.name, a1Action: currentAction })
        throw error
    } finally {
        restoreBinding()
    }
}

if (process.argv.includes("--commit-probe")) {
    const { caseSpecs } = await import("./icm3-a1-spec")
    let passed = 0
    const blocked: { name: string; error: string; detail?: string; action?: unknown }[] = []
    for (const spec of caseSpecs()) {
        try {
            const result = await compileSpec(spec)
            passed++
            console.log(
                JSON.stringify({
                    name: spec.name,
                    status: "compiled",
                    steps: result.steps.length,
                    observations: result.observations.size,
                }),
            )
        } catch (error) {
            const info = error as { detail?: string; a1Action?: unknown }
            blocked.push({
                name: spec.name,
                error: String(error),
                ...(info?.detail ? { detail: info.detail } : {}),
                action: info?.a1Action,
            })
            console.log(JSON.stringify(blocked.at(-1)))
        }
    }
    console.log(
        JSON.stringify({
            commitProbe: {
                passed,
                blocked,
                accounting: "fixture-only; not M2 acceptance",
                expectedComparisons: 0,
            },
        }),
    )
    if (blocked.length) process.exitCode = 1
}
