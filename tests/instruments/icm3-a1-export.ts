// Author: Partner-GPT 2026-10-31T16:30-05:00
// Edited by: Partner-GPT 2026-11-04T16:23-06:00 — bind generation to the current production tree and the accepted capacity-fact child pin.
// ONE instrument / ONE CaseSpec / C0's unchanged external fixture format.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { createFake } from "../../.c0/packages/core/test/acf/context/fake"
import {
    facts,
    SESSION,
    runContracts,
    template,
    type ContractAdapter,
    type Harness,
} from "../../.c0/packages/core/test/acf/context/suite"
import fixtures from "../../.c0/packages/core/test/acf/context/fixtures.json" with { type: "json" }
import audit from "../../.c0/packages/core/test/acf/context/audit-fixtures.json" with { type: "json" }
import consumer from "../../.c0/packages/core/test/acf/context/consumer-fixtures.json" with { type: "json" }
import reaudit from "../../.c0/packages/core/test/acf/context/reaudit-fixtures.json" with { type: "json" }
import { bindings, caseSpecs, type CaseSpec, type InputRow } from "./icm3-a1-spec"
import { v2Form } from "./icm3-a1-v2"
import { expectedSpec, executeNativeSubstory, summarizePresented } from "./icm3-a1-v1"
import { contractExpected } from "./icm3-a1-contract"
import { compileSpec } from "./icm3-a1-commit"
import { convertWithV2, converterProbe, sha, type ConversionJob } from "./icm3-a1-host"
import {
    assertExpectedImports,
    expectedImportGuardProof,
    expectedRoots,
} from "./icm3-a1-import-guard"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const OUTPUT = join(ROOT, "tests/fixtures/icm3-a1.json")
const BASE = "8ab416e66fada228b09b50621317e617b07e08c5"
const C0 = JSON.parse(readFileSync(join(ROOT, "c0-pin.json"), "utf8")).commit as string
type Step = Record<string, any> & { op: string }
export type A1Export = {
    source: { commit: string; note: string }
    template: typeof template
    rows: InputRow[]
    cases: {
        name: string
        slice: string
        rows: string[]
        steps: Step[]
        enroll?: false
        note: string
        checkpointClass?: CaseSpec["checkpointClass"]
    }[]
}

export function specificationCounts(specs: readonly CaseSpec[] = caseSpecs()) {
    const classes = { "v1-parity": 0, "contract-only": 0 }
    const slices = { M1: 0, M2: 0, M3: 0 }
    for (const spec of specs) {
        classes[spec.oracle]++
        slices[spec.slice]++
    }
    return { total: specs.length, classes, slices }
}

/** A failed compiler never becomes a fabricated commit or a silent/external pass. */
export class A1BuildBlocked extends Error {
    constructor(readonly diagnostics: Record<string, any>) {
        super(
            `A1 export not written: ${diagnostics.blocked.length} independent case(s) lack executable ICM commit steps`,
        )
    }
}

async function build() {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "mandatory xdg-isolate preload missing")
    execFileSync(process.execPath, ["scripts/c0-check.mjs"], { cwd: ROOT })
    assert.equal(JSON.parse(readFileSync(join(ROOT, "c0-pin.json"), "utf8")).commit, C0)
    const guard = { ...assertExpectedImports(expectedRoots()), ...expectedImportGuardProof() }
    const specs = caseSpecs(),
        classes = specificationCounts(specs)
    const all = new Map<string, InputRow>(),
        cases: A1Export["cases"] = []
    const conversions: { step: Step; job: ConversionJob }[] = []
    const blocked: Record<string, any>[] = [],
        nativeTraces: Record<string, any>[] = []
    for (const spec of specs) {
        const form = v2Form(spec)
        for (const row of form.all) {
            const existing = all.get(row.message.id)
            if (existing)
                assert.deepEqual(
                    existing,
                    row,
                    `shared fixture id has two native inputs: ${row.message.id}`,
                )
            else all.set(row.message.id, structuredClone(row))
        }
        // The expected producer executes first and receives ONLY authored inputs.
        // No reader/graph/active view/compiled semantic value enters this call.
        const native =
            spec.oracle === "v1-parity" || spec.wrapperBinding?.kind === "R68-marker"
                ? await expectedSpec(spec)
                : null
        const substory = native ? null : await executeNativeSubstory(spec)
        if (native || substory)
            nativeTraces.push({
                name: spec.name,
                scope: native ? spec.oracle : "contract-substory-only",
                trace: (native ?? substory)!.trace,
            })
        let compiled: Awaited<ReturnType<typeof compileSpec>>
        try {
            compiled = await compileSpec(spec)
        } catch (error) {
            const failure = error as { detail?: string; a1Action?: unknown }
            blocked.push({
                name: spec.name,
                oracle: spec.oracle,
                slice: spec.slice,
                error: String(error),
                detail: failure.detail,
                action: failure.a1Action,
            })
            continue
        }
        const coreReference = native ? null : await contractExpected(spec, form.all, compiled.steps)
        const steps = structuredClone(coreReference?.steps ?? compiled.steps) as Step[]
        const observations = new Map<
            number,
            { action: Extract<CaseSpec["actions"][number], { op: "observe" }>; projection: any }
        >()
        for (const action of spec.actions)
            if (action.op === "observe") {
                const index = compiled.observations.get(action.key)
                assert.notEqual(
                    index,
                    undefined,
                    `${spec.name}: compiler omitted an authored observation`,
                )
                const projection = native
                    ? native.observations.get(action.key)
                    : coreReference!.observations.get(index!)
                assert.ok(projection, `${spec.name}: independent expected observation missing`)
                if (native)
                    steps[index!].expect = {
                        rows: projection.rows.map((row: InputRow) =>
                            summarizePresented(row.message),
                        ),
                        labels: projection.labels,
                    }
                observations.set(index!, { action, projection })
            }
        const expanded: Step[] = []
        steps.forEach((step, index) => {
            expanded.push(step)
            const observation = observations.get(index)
            if (!observation?.action.convert) return
            assert.equal(
                observation.action.population,
                undefined,
                "a diagnostic population is not a converter request",
            )
            const convert: Step = {
                op: "convert",
                ...(step.boundary === undefined ? {} : { boundary: step.boundary }),
                expect: { converted: [] },
            }
            expanded.push(convert)
            conversions.push({
                step: convert,
                job: {
                    name: `${spec.name}/${expanded.length - 1}`,
                    rows: observation.projection.rows.map((row: InputRow) => row.message),
                    labels: observation.projection.labels,
                    model:
                        typeof step.boundary === "object"
                            ? step.boundary
                            : { providerID: "test", id: "model" },
                    kept: observation.projection.kept ?? {},
                },
            })
        })
        cases.push({
            name: spec.name,
            slice: spec.slice,
            rows: form.initial.map((row) => row.message.id),
            steps: expanded,
            ...(spec.enroll === false ? { enroll: false as const } : {}),
            ...(spec.checkpointClass ? { checkpointClass: spec.checkpointClass } : {}),
            note: `${spec.oracle}: ${spec.reason ?? "Actual archived v1 constructors, handlers, queue/execute and render on independently authored native content."} ${spec.note ?? ""}`,
        })
    }
    if (conversions.length) {
        const outputs = convertWithV2(conversions.map(({ job }) => job))
        conversions.forEach(({ step }, index) => {
            step.expect.converted = outputs[index]
        })
    }
    const data: A1Export = {
        source: {
            commit: BASE,
            note: `Independent A1 rebuild. Actual ICM produces ONLY commit inputs; expected roots are import-guarded. V1 ${bindings.v1}, native host ${bindings.v1Host}; C0 ${C0}; actual v2 converter ${bindings.converter}. Frozen 9776782 input content/explicit Core contract inputs only; all historical expected fields discarded. Four unreachable native /compact-after-ICM kept-cut stories are retired, not coverage. Checkpoint cases identify native-before-enrollment versus real handover/return. Case notes distinguish v1-parity UNDER DECLARED HOST BINDINGS from contract-only. A C0 contract checks application of supplied/compiled inputs, not their policy values. Fixture config: stepProtection=0, protected body/command/compress tools=[], protectedFilePatterns=[], M1 appliedCallPlaceholders=false (v1 default=true); M2 supplied-worker cases external. Bindings: ${JSON.stringify(bindings)} Convert projection is optional id, role and content[{type,text?,toolCallId=part.id,output=WHOLE part.result}]; tool input/name, providerExecuted/providerMetadata, message metadata and top-level media data excluded. Nested stored file items remain, not converted media (56e72 TODO). Boundary object supplies model, otherwise test/model. C0 match uses exact array lengths and expected keys only. Real Core alone executes convert; M2/M3 do not count at M1.`,
        },
        template,
        rows: [...all.values()],
        cases,
    }
    return { data, blocked, classes, guard, nativeTraces, converts: conversions.length }
}

export async function generate(): Promise<A1Export> {
    const result = await build()
    if (result.blocked.length)
        throw new A1BuildBlocked({
            blocked: result.blocked,
            specifications: result.classes,
            compiled: result.data.cases.length,
        })
    return result.data
}

/** The unchanged C0 suite closes over these fixture arrays. Swap data ONLY in memory. */
export async function fakeRun(data: A1Export, runExternal = false) {
    const packs: any[] = [fixtures, audit, consumer, reaudit],
        saved = packs.map((pack) => pack.rows)
    const passed: string[] = [],
        failures: { name: string; error: string }[] = [],
        external: string[] = [],
        realCoreOnly: { name: string; steps: number[] }[] = []
    try {
        packs.forEach((pack) => {
            pack.rows = []
        })
        for (const fixture of data.cases) {
            // C0 F-1 (b121056a9d): the suite reads ONE session-shaped pool with unique seqs and IDs.
            // A1 holds many independent sessions, so each case runs on exactly the rows it selects
            // and appends, in packet order; IDs are unique packet-wide, so the suite's selections are
            // the same rows as before.
            const own = new Set([...fixture.rows, ...fixture.steps.flatMap((step) => step.op === "append" ? [step.id as string] : [])])
            assert.ok(!own.has("*"), `${fixture.name}: a whole-pool selection has no single-session A1 pool`)
            packs[0].rows = data.rows.filter((row) => own.has(row.message.id as string))
            assert.equal(packs[0].rows.length, own.size, `${fixture.name}: every selected or appended row is in the packet`)
            const converts = fixture.steps.flatMap((step, index) =>
                step.op === "convert" ? [index] : [],
            )
            if (converts.length) realCoreOnly.push({ name: fixture.name, steps: converts })
            if (!runExternal && fixture.slice !== "M1") {
                external.push(fixture.name)
                continue
            }
            const sources = new WeakMap<Harness, ReturnType<typeof createFake>>()
            const adapter: ContractAdapter = {
                create: async (rows, enroll) =>
                    wrap(createFake(rows, { sessionID: SESSION }), enroll, SESSION),
                restart: async (host) =>
                    wrap(
                        createFake([], {
                            sessionID: host.sessionID,
                            snapshot: sources.get(host)!.drive.snapshot(),
                        }),
                        false,
                        host.sessionID,
                    ),
            }
            async function wrap(
                core: ReturnType<typeof createFake>,
                enroll: boolean,
                sessionID: typeof SESSION,
            ): Promise<Harness> {
                let floor: any
                const events: any[] = [],
                    notices: any[] = []
                await core.domain.register({
                    owner: "icm",
                    api: 1,
                    labels: data.template,
                    owns: async () => true,
                    hooks: {
                        project: async () => ({ figure: 0, overTrigger: false }),
                        prepared: async () => {},
                        lifecycle: async (event) => {
                            events.push(event)
                        },
                        preRender: async (event) => {
                            notices.push(event.notices)
                        },
                        floor: async () => floor,
                    },
                })
                if (enroll) await core.drive.enroll(facts(0, sessionID))
                const harness: Harness = {
                    sessionID,
                    domain: core.domain,
                    asOwner: core.asOwner,
                    scriptFloor: (value: any) => {
                        floor = value
                    },
                    invalidations: () => 0,
                    events: () => events,
                    notices: () => notices,
                    drive: {
                        ...core.drive,
                        configure: async () => {
                            throw new Error("A1 has no registration-reconfiguration input")
                        },
                        fork: async (input: any) => {
                            const fork = core.drive.fork(input)
                            return wrap(
                                createFake([], {
                                    sessionID: input.sessionID,
                                    snapshot: fork.snapshot,
                                }),
                                false,
                                input.sessionID,
                            )
                        },
                    },
                }
                sources.set(harness, core)
                return harness
            }
            try {
                await runContracts(adapter, undefined, [
                    { ...fixture, steps: fixture.steps.filter((step) => step.op !== "convert") },
                ] as any)
                passed.push(fixture.name)
            } catch (error) {
                failures.push({ name: fixture.name, error: String(error) })
            }
        }
    } finally {
        packs.forEach((pack, index) => {
            pack.rows = saved[index]
        })
    }
    return { passed, failures, external, realCoreOnly }
}

async function main() {
    if (process.argv.includes("--converter-probe")) {
        converterProbe()
        return
    }
    const result = await build()
    const fake = await fakeRun(result.data, process.argv.includes("--diagnose-external"))
    const diagnostic = {
        specifications: result.classes,
        compiled: result.data.cases.length,
        converts: result.converts,
        candidateSha256: sha(JSON.stringify(result.data)),
        candidateOnly: result.blocked.length > 0,
        blocked: result.blocked,
        fake: {
            passed: fake.passed.length,
            failures: fake.failures,
            external: fake.external.length,
            realCoreOnly: fake.realCoreOnly,
        },
        guard: result.guard,
    }
    if (process.argv.includes("--diagnose") || process.argv.includes("--diagnose-external")) {
        console.log(JSON.stringify(diagnostic, null, 2))
        if (result.blocked.length || fake.failures.length) process.exitCode = 1
        return
    }
    if (result.blocked.length) throw new A1BuildBlocked(diagnostic)
    // Normalize dates through C0's own encoding; expected values were already computed independently.
    result.data.rows = result.data.rows.map((row) => ({
        seq: row.seq,
        message: Schema.encodeSync(SessionMessage.Info)(
            Schema.decodeUnknownSync(SessionMessage.Info)(row.message),
        ) as Record<string, any>,
    }))
    const bytes = JSON.stringify(result.data, null, 2) + "\n"
    if (process.argv.includes("--check"))
        assert.equal(
            readFileSync(OUTPUT, "utf8"),
            bytes,
            "generated A1 export is not byte-identical",
        )
    else writeFileSync(OUTPUT, bytes)
    console.log(
        JSON.stringify(
            { ...diagnostic, file: OUTPUT, sha256: sha(bytes), bytes: Buffer.byteLength(bytes) },
            null,
            2,
        ),
    )
    if (fake.failures.length) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
