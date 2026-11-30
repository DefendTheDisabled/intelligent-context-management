// Author: Partner-GPT 2026-11-01T00:14-05:00
// Edited by: Associate-GPT 2026-11-04T15:32-06:00 — Part 2 checkpoint reachability, handover/return producer and owned Git inputs.
// One content-and-v1-operation specification. Both native forms start here, never in lib/.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

export type InputRow = { seq: number; message: Record<string, any> }
export type Invocation = { messageID: string; callID: string }
export type Action =
    | {
          op: "stage"
          tool: "prune" | "extract-distill" | "compress"
          args: any
          at: Invocation
          rejects?: boolean
      }
    | { op: "execute"; at: Invocation }
    | { op: "promote"; refs: string[] }
    | { op: "sweep"; args: string[] }
    | { op: "append"; row: InputRow }
    | {
          op: "observe"
          key: string
          boundary?: any
          population?: { lo: number; hi: number }
          convert?: boolean
      }
    | { op: "revert"; seq: number }
    | { op: "restart" }
    | { op: "fork"; target: string }
    | { op: "core"; step: Record<string, any> }
export type CaseSpec = {
    name: string
    slice: "M1" | "M2" | "M3"
    oracle: "v1-parity" | "contract-only"
    reason?: string
    rows: InputRow[]
    actions: Action[]
    emit?: boolean
    placeholders?: boolean
    pendingM1f?: boolean
    /** Sole authority for the native Uc/As -> Core wrapper-position difference. */
    wrapperBinding?: { kind: "R68-marker" | "R73" | "R74"; afterBlock?: number }
    /** C0 import-contract inputs start unenrolled; this does not invoke an importer. */
    enroll?: boolean
    note?: string
    checkpointClass?: "native-before-enrollment" | "handover-return"
}
export const model = { providerID: "test", id: "model" }
export const mid = (name: string) => `msg_a1_${name}`
export const inputRow = (
    seq: number,
    name: string,
    type: string,
    extra: object = {},
): InputRow => ({
    seq,
    message: {
        id: mid(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant" ? { agent: "build", model, content: [] } : {}),
        ...extra,
    },
})
export const inputTool = (
    id: string,
    name = "read",
    input: any = { filePath: "fixture.txt" },
    text = "Raw body. ".repeat(40),
    status = "completed",
): any => ({
    id,
    type: "tool",
    name,
    time: { created: 2, ...(status === "completed" || status === "error" ? { completed: 3 } : {}) },
    state: {
        status,
        input,
        ...(status === "completed"
            ? { content: [{ type: "text", text }] }
            : status === "error"
              ? { error: { type: "tool.execution", message: "kept error" } }
              : { metadata: {} }),
    },
})
export function basicSpec(
    name: string,
    tool: "prune" | "extract-distill" | "compress",
    args: any,
    item = inputTool("call_body"),
    siblings = true,
): CaseSpec {
    const at = { messageID: mid(`${name}_stage1`), callID: "call_stage1" }
    const execute = { messageID: mid(`${name}_exec1`), callID: "call_exec1" }
    return {
        name,
        slice: "M1",
        oracle: "v1-parity",
        rows: [
            inputRow(1, `${name}_goal`, "user", { text: "Goal" }),
            inputRow(2, `${name}_body`, "assistant", {
                content: [...(siblings ? [{ type: "text", text: "retained sibling" }] : []), item],
            }),
            inputRow(5, `${name}_stage1`, "assistant", {
                content: [inputTool(at.callID, tool, structuredClone(args), "staged")],
            }),
            inputRow(8, `${name}_exec1`, "assistant", {
                content: [inputTool(execute.callID, "execute-management", {}, "applied")],
                tokens: { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            }),
        ],
        actions: [
            { op: "stage", tool, args: structuredClone(args), at },
            { op: "execute", at: execute },
            { op: "observe", key: "applied" },
        ],
    }
}

/** Policy and host correspondences are runner obligations, not computed expected values. */
export const bindings = {
    v1: "8881b757daf91247a065de2bf4f61535c7893c4b",
    v1Host: "9d75c7495e",
    converter: "b418ce8acc",
    stepProtection: 0,
    placeholders: false,
    compaction:
        "A plain completed Core checkpoint becomes native v1 Uc (id + _marker, user compaction part), then As (the checkpoint id, assistant summary:true). Refs in actions are native-v1 refs, including Uc. The commit runner translates by independent row correspondence; Core counts the checkpoint once.",
    wrappers:
        "Retain real native order. Default fold places the wrapper at the native marker seam. Only wrapperBinding may change that fold: R68-marker has no separate Core marker input, uses the summary-start Core counterpart, and is a known host difference/not red; R73/R74 place the wrapper after the declared block. Never derive wrapper position from compiled records. S7 preserves As with ordinary block-before-wrapper folding.",
    structuredOutput:
        "Preserve files; replace the first text item; drop later text items; prepend text if absent. A changed assistant text loses its native proof. Structured-result labels are separate final items.",
    labels: "Stable Core ordinals and final label-item placement are host bindings. Filter hosted calls only in the v1 tagger binding view; hosted-only rows use the adopted trailing binding. A terminal errored local tool that v1 leaves untagged (v1 tags only a completed last tool) carries the row label inside its error.message (CP-ocp-097 17.44, C0 e025): a declared host difference, not v1 parity.",
    terminal:
        "Retain diagnostic rows/ordinals/labels. Conversion suppresses only the qualified terminal suffix of otherwise-empty assistant label placeholders; never meaningful or nonterminal turns. This is the accepted Core guard, not v1 host-byte equality.",
    nativeWindows:
        "Native-window selection/placement and Core kept-text selection are contract-only; the pinned v2 converter formats their independently selected inputs.",
} as const

const INPUT_PIN = "b4d32ba57533f7199adafdb9a931022b9ca6a148"
const INPUT_REPO =
    process.env.ICM_V1_ORACLE_GIT_ROOT ?? fileURLToPath(new URL("../..", import.meta.url))

/** These four native /compact-after-ICM stories have no producer under Part 2.
 * Handover has no keepID; a pre-enrollment kept slice cannot contain ICM records. */
export const retiredPart2Cases = {
    kept_cut_visible:
        "Retired: native /compact created a keepID checkpoint after a live ICM compression; accepted sessions cannot create that checkpoint.",
    kept_cut_hidden:
        "Retired: native /compact created a keepID checkpoint after ICM compression and block hiding; a handover copies the local presentation without keepID instead.",
    "kept_cut_owner-retired":
        "Retired: native /compact created a keepID checkpoint after compress/execute/prune b1/execute; pre-enrollment kept text cannot contain that ICM omission floor.",
    kept_cut_consuming:
        "Retired: native /compact created a keepID checkpoint after ICM consumed an earlier unit; neither pre-enrollment compaction nor handover produces that kept population.",
} as const

export const preEnrollmentCheckpointCases = [
    "carrier_checkpoint_order",
    "carrier_after_checkpoint",
    "compaction_marker_start",
    "compaction_summary_start",
    "compaction_next_row_start",
    "compaction_s7_preserve_summary",
    "compaction_r73_older_live_at_r",
    "compaction_r74_same_author",
    "compaction_r74_unsettled",
    "cs2_compaction-edge-and-kept-text",
    "cs2_compaction-anchor-omitted",
    "cs2_native-inside-omission",
    "cs2_native-adjacent-omission",
    "cs2_malformed-native-omitted-reexpands",
    "cs2_local-reader-skips-native",
    "cs2_foreign-native-retirement-while-omitted",
    "lineage_revert_tail",
] as const
type FrozenInput = {
    name: string
    slice: CaseSpec["slice"]
    rows: InputRow[]
    appended: InputRow[]
    contractActions?: Action[]
    enroll?: boolean
}

// Only these cases may retain historical Core commit/lifecycle INPUTS. Every expected
// presentation, conversion and view value is discarded before any input is projected.
// The runner regenerates these contracts with C0's pure reference, never the old oracle.
const suppliedContracts: Record<string, string> = {
    hidden_raw_tail:
        "Core preparation-author/raw-tail binding plus terminal-placeholder conversion guard. The historical preparation is not a v1 execute call; supplied Core inputs test that contract, not v1 handler parity.",
    sweep_after_boundary:
        "Raw Core after-author/not-settled negative; no v1 operation promises this Core validation result.",
    prior_accepted_a_rejected_b:
        "Core stale-base rejection after accepted A, including cold observation. A stale Core base is not a v1 management failure.",
    "cs2_compaction-edge-and-kept-text":
        "Core checkpoint population, keepID and kept-text selection have no equivalent single v1 checkpoint/kept-population operation.",
    "cs2_compaction-anchor-omitted":
        "Historical pre-enrollment keep-only checkpoint omission is a Core zero-omit contract, not v1 summary hiding. The summary-operation cases separately exercise actual v1 summary operations.",
    "cs2_native-inside-omission":
        "Provider-native window and Core population applicability, not native v1-window parity.",
    "cs2_native-adjacent-omission":
        "Provider-native window/adjacent omission selection is a Core population contract.",
    "cs2_malformed-native-omitted-reexpands":
        "Malformed native-window fallback/re-expansion is a Core loader contract, not a v1 tool operation.",
    "cs2_local-reader-skips-native":
        "Core local-reader native-window skip and population selection have no corresponding v1 handler.",
    "cs2_foreign-native-retirement-while-omitted":
        "Foreign-model native-window/instruction retirement is a Core contract; the historical checkpoint-only omission is degenerate.",
    "cs2_instruction-retirement":
        "Core instruction rebaseline/retirement is not produced by a v1 management operation.",
    lineage_revert_tail:
        "Core model-dependent populations and consumed-unit lineage across checkpoints 40/90. Full P/U/revert/restart/both-model tail is a C0 contract, not native v1 population parity.",
    ds07: "Supplied quiescent CP-077 tool.input record; the M2 reconciler is not executed.",
    placeholders_counter_recovery:
        "Supplied M2 counter A/B/A, failed-count/no-op/recovery desired records. No counter/reconciler worker is executed.",
    placeholders_reconcile:
        "Supplied M2 on/off/on placeholder records and D5 product hide; no reconciler/worker acceptance.",
    placeholders_extract_distill:
        "Supplied M2 predecessor/successor input placeholders and feature-off restoration; no worker is executed.",
    ds13_withholding:
        "Supplied rerun-safe withholding record and lifecycle; no M2 overflow/floor worker is executed.",
    withholding_caution:
        "Supplied caution-tier withholding record and lifecycle; no M2 overflow/floor worker is executed.",
    "withholding_storage-only":
        "Supplied storage-only withholding record and lifecycle; no M2 overflow/floor worker is executed.",
    shell_prune:
        "Native ! shell envelope/body replacement supplied at the Core record boundary; the M2 shell adapter is not executed. This is not a native v1 shell-constructor claim.",
    "shell_extract-distill":
        "Native ! shell envelope/body replacement supplied at the Core record boundary; the M2 shell adapter is not executed. This is not a native v1 shell-constructor claim.",
    imported_two_applications:
        "Supplied synthetic import packet with two historical applications and revert between them; no M3 extractor/converter/importer or v1 handler import is executed.",
    ds12_imported_legacy:
        "Supplied legacy import summary/floor packet; no M3 extractor, saved-state decoder or native v1 import operation is executed.",
    byte_equality_refuse_runner:
        "Isolated M2 preRender refuse-policy passage, without a management application. No v1 presentation or completed-runner byte-equality claim.",
}

let inputCache: Map<string, FrozenInput> | undefined
function inputs(): Map<string, FrozenInput> {
    if (inputCache) return inputCache
    const source = JSON.parse(
        execFileSync("git", ["show", `${INPUT_PIN}:tests/fixtures/icm3-a1.json`], {
            cwd: INPUT_REPO,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
        }),
        // Reviver runs bottom-up: no parsed parent ever receives an old expected object.
        (key, value) => (key === "expect" || key === "expected" ? undefined : value),
    )
    const rows = new Map<string, InputRow>(
        source.rows.map((row: InputRow) => [row.message.id, row]),
    )
    const get = (id: string) => {
        const row = rows.get(id)
        assert.ok(row, `missing frozen INPUT row ${id}`)
        return structuredClone(row)
    }
    const admitted = source.cases.filter((entry: any) => !(entry.name in retiredPart2Cases))
    inputCache = new Map(
        admitted.map((entry: any) => {
            const projected: FrozenInput = {
                name: entry.name,
                slice: entry.slice,
                rows: entry.rows.map(get),
                appended: entry.steps
                    .filter((step: any) => step.op === "append")
                    .map((step: any) => get(step.id)),
                ...(entry.enroll === false ? { enroll: false } : {}),
            }
            if (suppliedContracts[entry.name]) {
                projected.contractActions = entry.steps.flatMap(
                    (step: any, index: number): Action[] => {
                        if (step.op === "convert") return []
                        if (step.op === "present")
                            return [
                                {
                                    op: "observe",
                                    key: `contract-${index}`,
                                    ...(step.boundary === undefined
                                        ? {}
                                        : { boundary: structuredClone(step.boundary) }),
                                    ...(step.population === undefined
                                        ? {}
                                        : { population: structuredClone(step.population) }),
                                    ...(entry.steps[index + 1]?.op === "convert"
                                        ? { convert: true }
                                        : {}),
                                },
                            ]
                        if (step.op === "append") return [{ op: "append", row: get(step.id) }]
                        if (step.op === "restart") return [{ op: "restart" }]
                        if (step.op === "revert") return [{ op: "revert", seq: step.boundary }]
                        // These are C0 INPUTS, including declared negative rejection codes, not
                        // values read from a compiler/reader or old present/convert/view oracle.
                        assert.ok(
                            ["commit", "view", "bind", "preRender", "fork"].includes(step.op),
                            `unclassified Core input ${step.op}`,
                        )
                        return [{ op: "core", step: structuredClone(step) }]
                    },
                )
            }
            return [entry.name, projected]
        }),
    )
    assert.equal(source.cases.length, 96, "immutable input inventory changed")
    assert.equal(
        inputCache.size,
        92,
        "retain every frozen input except the four unreachable kept cuts",
    )
    return inputCache
}

const usage = () => ({ input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } })
function sourceInput(name: string): FrozenInput {
    const source = inputs().get(name)
    assert.ok(source, `unknown input case ${name}`)
    return structuredClone(source)
}
function start(name: string): CaseSpec {
    const source = sourceInput(name)
    const spec: CaseSpec = {
        name,
        slice: source.slice,
        oracle: "v1-parity",
        rows: source.rows,
        actions: [],
    }
    // Accounting/reading fixture data, never management state. Sweep and execute need a
    // real-shaped accepted usage reading on the relevant completed assistant.
    for (const row of spec.rows)
        if (row.message.type === "assistant" && row.message.time.completed !== undefined)
            row.message.tokens = usage()
    return spec
}
function contract(name: string): CaseSpec {
    const source = sourceInput(name)
    assert.ok(source.contractActions, `not an admitted supplied-input contract: ${name}`)
    const spec: CaseSpec = {
        name,
        slice: source.slice,
        oracle: "contract-only",
        reason: suppliedContracts[name],
        rows: source.rows,
        actions: source.contractActions,
        ...(source.enroll === false ? { enroll: false } : {}),
        ...(name === "ds07" || name.startsWith("placeholders_") ? { placeholders: true } : {}),
        note: "Frozen raw content plus explicitly admitted Core INPUTS only. Recompute every observation with C0's pure reference; do not load the old expected values or count this as v1 parity.",
    }
    if (name === "byte_equality_refuse_runner") {
        // This isolated policy probe now has its own row namespace. Its old shared
        // rows also carried the other case's historical management arguments/usage;
        // they must not alias the independently rebuilt M1 content specification.
        for (const row of spec.rows)
            row.message.id = row.message.id.replace(
                "byte_equality_refuse_",
                "byte_equality_refuse_runner_",
            )
    }
    return spec
}
function allRows(spec: CaseSpec): InputRow[] {
    return [
        ...spec.rows,
        ...spec.actions.flatMap((action) => (action.op === "append" ? [action.row] : [])),
    ]
}
function invocation(spec: CaseSpec, callID: string): { at: Invocation; item: any; row: InputRow } {
    const matches = allRows(spec).flatMap((row) =>
        (row.message.content ?? [])
            .filter((item: any) => item.type === "tool" && item.id === callID)
            .map((item: any) => ({ at: { messageID: row.message.id, callID }, item, row })),
    )
    assert.equal(matches.length, 1, `${spec.name}: unique stored call ${callID}`)
    return matches[0]
}
function stage(
    spec: CaseSpec,
    number: number,
    tool: "prune" | "extract-distill" | "compress",
    args: any,
    rejects = false,
) {
    const call = invocation(spec, `call_stage${number}`)
    call.item.name = tool
    call.item.state.input = structuredClone(args)
    spec.actions.push({
        op: "stage",
        tool,
        args: structuredClone(args),
        at: call.at,
        ...(rejects ? { rejects: true } : {}),
    })
}
function execute(spec: CaseSpec, number: number) {
    const call = invocation(spec, `call_exec${number}`)
    call.item.name = "execute-management"
    call.item.state.input = {}
    call.row.message.tokens = usage()
    spec.actions.push({ op: "execute", at: call.at })
}
function apply(
    spec: CaseSpec,
    number: number,
    tool: "prune" | "extract-distill" | "compress",
    args: any,
) {
    stage(spec, number, tool, args)
    execute(spec, number)
}
function append(spec: CaseSpec, row: InputRow) {
    spec.actions.push({ op: "append", row })
}
function next(spec: CaseSpec, number: number, seq = 10 * number, executed = seq + 2) {
    append(
        spec,
        inputRow(seq, `${spec.name}_stage${number}`, "assistant", {
            content: [inputTool(`call_stage${number}`, "compress", {}, "staged")],
        }),
    )
    append(
        spec,
        inputRow(executed, `${spec.name}_exec${number}`, "assistant", {
            content: [inputTool(`call_exec${number}`, "execute-management", {}, "applied")],
            tokens: usage(),
        }),
    )
}
function instruction(spec: CaseSpec, seq: number, initial = false) {
    const row = inputRow(seq, `${spec.name}_instruction_${seq}`, "user", {
        text: "Continue with the requested management of earlier material; retain this instruction.",
    })
    if (initial) spec.rows.push(row)
    else append(spec, row)
    spec.rows.sort((a, b) => a.seq - b.seq)
}
const prune = (...ids: string[]) => ({ ids })
const distill = (id: string, distillation: string) => ({ targets: [{ id, distillation }] })
const compress = (startId: string, endId: string, number = 1, extra: object = {}) => ({
    topic: "export",
    content: { startId, endId, summary: `Exported summary ${number}.` },
    ...extra,
})
function observe(
    spec: CaseSpec,
    key: string,
    convert = false,
    boundary?: any,
    population?: { lo: number; hi: number },
) {
    assert.ok(!population || !convert, "explicit population conversions are not qualified")
    spec.actions.push({
        op: "observe",
        key,
        ...(convert ? { convert: true } : {}),
        ...(boundary === undefined ? {} : { boundary }),
        ...(population === undefined ? {} : { population }),
    })
}

const existingConversionCases = new Set([
    "drop_empty",
    "converter_original_empty",
    "hidden_raw_tail",
    "carrier_checkpoint_order",
    "carrier_after_checkpoint",
    "cs2_multiple-parts-tool-row-omitted",
    "cs2_tool-pair-adjacent-edge",
    "cs2_compaction-edge-and-kept-text",
    "cs2_compaction-anchor-omitted",
    "cs2_native-inside-omission",
    "cs2_native-adjacent-omission",
    "cs2_malformed-native-omitted-reexpands",
    "cs2_local-reader-skips-native",
    "cs2_foreign-native-retirement-while-omitted",
    "cs2_all-rows-omitted",
    "attachments_text-file-text",
    "attachments_file-text",
    "attachments_file-only",
    "label_hosted_only",
    "label_hosted_last",
    "strip_labels",
    "strip_deny",
])

function ordinaryCases(): CaseSpec[] {
    const specs: CaseSpec[] = []
    for (const tool of ["read", "question", "edit", "write"])
        for (const status of ["completed", "error"])
            for (const operation of ["prune", "extract-distill"] as const) {
                const name = `matrix_${tool}_${status}_${operation}`
                const args =
                    operation === "prune"
                        ? prune("msg0001-body")
                        : distill("msg0001-body", "Oracle product")
                // Preserve the two already-proven bounded witnesses exactly.
                if (tool === "read" && status === "completed") {
                    specs.push(basicSpec(name, operation, args))
                    continue
                }
                const spec = start(name)
                const rejected =
                    operation === "extract-distill" && (status === "error" || tool !== "read")
                stage(spec, 1, operation, args, rejected)
                if (!rejected) execute(spec, 1)
                observe(spec, rejected ? "unsupported-form-unchanged" : "applied")
                specs.push(spec)
            }
    {
        const spec = start("drop_empty")
        apply(spec, 1, "prune", prune("msg0001-body"))
        observe(spec, "label-only-emptied-parent", true)
        specs.push(spec)
    }
    {
        const spec = start("converter_original_empty")
        observe(spec, "original-empty-nonterminal", true)
        spec.note =
            "No-error originally-empty assistant followed by a real user. N-1 label-only bridge must survive; this is not the terminal-placeholder guard or an error/refusal witness."
        specs.push(spec)
    }
    for (const number of [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 14, 15]) {
        const name = `ds${String(number).padStart(2, "0")}`
        const spec =
            number === 1
                ? basicSpec(name, "compress", {
                      topic: "source",
                      content: {
                          startId: "msg0001",
                          endId: "msg0001",
                          summary: "Exported summary 1.",
                      },
                  })
                : start(name)
        if (number === 8) {
            const midstep = sourceInput(name).appended.find(
                (row) => row.message.id === mid(`${name}_midstep`),
            )!
            // Initial rows end at 8; enrollment consumes durable seq 9. Preserve
            // the after-author/before-commit story without reusing enrollment's seq.
            midstep.seq = 10
            midstep.message.time.created = 10
            append(spec, midstep)
        }
        if (number !== 1)
            apply(
                spec,
                1,
                number === 6 ? "extract-distill" : number === 9 ? "prune" : "compress",
                number === 6
                    ? distill("msg0001-body", "first distillation")
                    : number === 9
                      ? prune("msg0001-body")
                      : compress("msg0001", "msg0001"),
            )
        if (number !== 1) observe(spec, "first-application")
        if ([2, 3, 4, 5, 6].includes(number)) {
            next(spec, 2, 15)
            apply(
                spec,
                2,
                number === 5 || number === 6 ? "prune" : "compress",
                number === 5
                    ? prune("b1")
                    : number === 6
                      ? prune("msg0001-body")
                      : compress("b1", "b1", 2, { replace: ["b1"] }),
            )
            observe(spec, "second-application")
        }
        if ([2, 3].includes(number)) {
            next(spec, 3, 25)
            apply(spec, 3, "compress", compress("b2", "b2", 3, { replace: ["b2"] }))
            observe(spec, "third-application")
        }
        if (number === 9)
            append(
                spec,
                sourceInput(name).appended.find((row) => row.message.id === mid(`${name}_future`))!,
            )
        if (number === 10) spec.actions.push({ op: "restart" })
        else
            spec.actions.push({
                op: "revert",
                seq:
                    number === 8
                        ? 9
                        : number === 9
                          ? 12
                          : number === 2
                            ? 27
                            : [3, 4, 5, 6].includes(number)
                              ? 17
                              : 8,
            })
        observe(spec, number === 10 ? "restart-unchanged" : "confirmed-undo")
        if ([11, 14].includes(number)) {
            spec.actions.push({ op: "restart" })
            observe(spec, "cold-after-undo")
        }
        spec.note =
            number === 9
                ? "Real prune/execute provides the management substory; the later confirmed undo retains the earlier application. This does not certify the old Core preparation-author binding."
                : number === 10
                  ? "Real scratch save/reload after execute. Staged host revert then clear is separately owed; restart is not a substitute for that Core lifecycle proof."
                  : "Use real native v1 stage/execute, confirmed stored-prefix undo, and empty-memory restart where specified; do not remap a journal from Core. DS11/14 also retain the block-label high-water obligation in the runner."
        specs.push(spec)
    }
    for (const operation of ["prune", "extract-distill"] as const) {
        const spec = start(`journal_${operation}`)
        apply(spec, 1, "extract-distill", distill("msg0001-body", "initial product"))
        observe(spec, "predecessor")
        next(spec, 2, 20)
        apply(
            spec,
            2,
            operation,
            operation === "prune"
                ? prune("msg0001-body")
                : distill("msg0001-body", "refined product"),
        )
        observe(spec, "successor")
        spec.actions.push({ op: "restart" })
        observe(spec, "cold-successor")
        spec.actions.push({ op: "revert", seq: 22 })
        observe(spec, "restored-predecessor")
        specs.push(spec)
    }
    {
        const spec = start("sweep_same_row")
        spec.actions.push({ op: "sweep", args: ["1"] })
        observe(spec, "operator-same-row")
        spec.note =
            "Real v1 sweep of the sole completed read, with its genuine after-part boundary. Completed owner usage is fixture input, not a hand-authored management revision."
        specs.push(spec)
    }
    return specs
}

function carrierCases(): CaseSpec[] {
    return ["carrier_before_keep_goal", "carrier_checkpoint_order", "carrier_after_checkpoint"].map(
        (name) => {
            const spec = start(name)
            // A separate later instruction makes the goal/marker OLD before promotion.
            // It follows every range endpoint and so does not alter these literal refs.
            instruction(spec, 4, true)
            if (name === "carrier_before_keep_goal") {
                spec.actions.push({ op: "promote", refs: ["msg0000"] })
                apply(
                    spec,
                    1,
                    "compress",
                    compress("msg0000", "msg0001", 1, { preserve: ["msg0000"] }),
                )
            } else if (name === "carrier_checkpoint_order") {
                // Native order: Uc0, As1, goal2, body3, instruction4, stage5, exec6.
                spec.actions.push({ op: "promote", refs: ["msg0002"] })
                apply(
                    spec,
                    1,
                    "compress",
                    compress("msg0000", "msg0003", 1, { preserve: ["msg0001"] }),
                )
                spec.note =
                    "S7: native Uc/As pair; preserve As, carrier before checkpoint wrapper. No summary-hide compiler use. Core's one ordinal for Uc/As is the declared binding."
            } else {
                spec.actions.push({ op: "promote", refs: ["msg0002"] })
                apply(
                    spec,
                    1,
                    "compress",
                    compress("msg0002", "msg0003", 1, { preserve: ["msg0002"] }),
                )
                spec.note =
                    "Begin at the next user after native Uc/As; preserve that goal. Summary stays, carrier follows the checkpoint."
            }
            observe(spec, "carrier-order", existingConversionCases.has(name))
            return spec
        },
    )
}

function rowCases(): CaseSpec[] {
    const controlReasons: Record<string, string> = {
        system: "Core system-row persistence/passthrough, not a v1 user/assistant native message.",
        shell: "Core shell lifecycle row; ordinary read pruning is a real-operation substory, not native ! shell adapter parity.",
        compaction:
            "Part 2 handover/return creates a marked summary boundary and local presentation copies after a real prune application. Native /compact under an accepting owner is unreachable. This intentional Core-only lifecycle contract is not whole-case v1 parity.",
        "location-switched":
            "Core location-switch lifecycle control has no v1 native management message.",
        "agent-switched":
            "Core agent-switch lifecycle control has no v1 native management message.",
        "model-switched":
            "Core model-switch lifecycle control has no v1 native management message.",
        idle: "Core idle lifecycle control has no v1 native management message.",
    }
    return [
        "system",
        "user",
        "synthetic",
        "skill",
        "shell",
        "location-switched",
        "assistant",
        "compaction",
        "agent-switched",
        "model-switched",
        "idle",
    ].map((kind) => {
        const name = `row_${kind}`,
            spec = start(name)
        apply(spec, 1, "prune", prune("msg0001-body"))
        if (kind === "compaction") {
            spec.oracle = "contract-only"
            spec.reason = controlReasons.compaction
            spec.checkpointClass = "handover-return"
            observe(spec, "managed-before-handover")
            spec.actions.push({
                op: "core",
                step: { op: "handover", input: { eventID: "evt_a1_row_compaction_handover" } },
            })
            spec.actions.push({ op: "core", step: { op: "status" } })
            observe(spec, "native-local-copies")
            spec.actions.push({ op: "core", step: { op: "return" } })
            spec.actions.push({ op: "core", step: { op: "status" } })
            observe(spec, "managed-after-return")
            spec.actions.push({ op: "restart" })
            observe(spec, "cold-after-return")
            spec.note =
                "Actual prune/execute remains an independently executed native v1 substory. The checkpoint is now produced by Core's real handover driver, not appended while owned. Native mode bypasses owner records/template; return preserves durable state and resumes on the copied local presentation."
            return spec
        }
        const sample = sourceInput(name).appended[0]
        // Preserve authored content/membership, but make an actual later append rather
        // than the old artificial insertion at seq3 after an already-stored seq8.
        sample.seq = 12
        sample.message.time = {
            ...sample.message.time,
            created: 12,
            ...(sample.message.time.completed === undefined ? {} : { completed: 13 }),
        }
        append(spec, sample)
        observe(spec, "appended-row")
        if (controlReasons[kind]) {
            spec.oracle = "contract-only"
            spec.reason = controlReasons[kind]
            spec.note =
                "The prune substory must still execute actual tools to produce commit steps. Only the Core-only row/whole presentation uses the independent C0 reference; do not count the whole case as v1 parity."
        }
        return spec
    })
}

function floorCases(): CaseSpec[] {
    const definitions = [
        {
            name: "inclusive-sparse-edges",
            lo: "msg0001",
            hi: "msg0002",
            users: ["msg0001", "msg0002"],
        },
        { name: "multiple-parts-tool-row-omitted", lo: "msg0001", hi: "msg0001", users: [] },
        { name: "tool-pair-adjacent-edge", lo: "msg0000", hi: "msg0000", users: ["msg0000"] },
        { name: "all-rows-omitted", lo: "msg0000", hi: "msg0001", users: ["msg0000"] },
        {
            name: "overlapping-unsorted-ranges",
            lo: "msg0001",
            hi: "msg0004",
            users: ["msg0001", "msg0002", "msg0003", "msg0004"],
        },
    ]
    return definitions.map(({ name, lo, hi, users }) => {
        const spec = start(`cs2_${name}`)
        instruction(spec, 900, true)
        if (users.length) spec.actions.push({ op: "promote", refs: users })
        apply(spec, 1, "compress", compress(lo, hi))
        next(spec, 2, 1010)
        apply(spec, 2, "prune", prune("b1"))
        observe(spec, "carrierless-floor", existingConversionCases.has(spec.name), {
            providerID: "test",
            id: "synthetic",
        })
        spec.note =
            "Floor equivalent is produced ONLY by real compress -> execute -> prune b1 -> execute, never a fabricated legacy floor. Sparse endpoints are inclusive. Original CS2 loader/native/kept assertions remain separate. " +
            (name === "overlapping-unsorted-ranges"
                ? "The authored source intervals [4,5],[2,3],[3,4] normalize to [2,5]; this actual operation tests that normalized content, not Core's raw-overlap validation."
                : "")
        return spec
    })
}

function contentCases(): CaseSpec[] {
    const specs: CaseSpec[] = []
    for (const layout of ["text-file-text", "file-text", "file-only"]) {
        const spec = start(`attachments_${layout}`)
        apply(spec, 1, "extract-distill", distill("msg0001-body", "distilled with file retained"))
        observe(spec, "structured-output", true)
        spec.note =
            "Native v1 holds output text plus attachments. Inversion preserves files, replaces first text/removes later text or prepends when absent; final structured-result label is the declared Core binding, not v1 host-byte equality."
        specs.push(spec)
    }
    for (const variant of ["only", "last", "last-after-running"]) {
        const spec = start(`label_hosted_${variant}`)
        observe(spec, "hosted-label-binding", existingConversionCases.has(spec.name))
        spec.note =
            "No management operation. Hosted parts are present in raw content but filtered only from v1's tagger-binding view. Compare the adopted hosted/trailing placement, not raw-v1 hosted placement."
        specs.push(spec)
    }
    for (const emit of [true, false]) {
        const spec = start(`strip_${emit ? "labels" : "deny"}`)
        spec.emit = emit
        observe(spec, "strip-own-text-skill-and-proof", true)
        spec.note =
            "Run actual v1 stripping before labelling, including attached skill text. emit=false suppresses new labels, not stripping. Changed text loses its native proof under the declared host binding. No management journal is needed; the deny case declares its template-only configuration transition in Core."
        specs.push(spec)
    }
    {
        const spec = start("freshness_append_and_hold_expiry")
        apply(spec, 1, "extract-distill", distill("msg0001-body", "stable prior product"))
        observe(spec, "before-appends")
        for (const [index, row] of sourceInput(spec.name).appended.entries()) {
            append(spec, row)
            observe(spec, `append-${index}`)
        }
        spec.note =
            "No management commit between the five append observations. stepProtection remains zero: this case proves append/ref freshness, NOT four-step hold expiry. Actual same-item/hold-age observer proof remains separately owed."
        specs.push(spec)
    }
    for (const status of ["running", "completed"]) {
        const spec = start(`freshness_terminal_${status}`)
        const result = spec.rows.find((row) => row.message.id === mid(`${spec.name}_result`))!
        spec.rows = spec.rows.filter((row) => row !== result)
        apply(spec, 1, "prune", prune("msg0001-body"))
        append(spec, result)
        observe(spec, `terminal-snapshot-${status}`)
        spec.note =
            "Separate native running/completed snapshots appended AFTER the ordinary application, so a later unfinished request never owns an earlier execute call. This is not a same-session item-update witness. No replacement management state is copied from a reader."
        specs.push(spec)
    }
    return specs
}

function lifecycleAndRegions(): CaseSpec[] {
    const specs: CaseSpec[] = []
    for (const mode of ["restart", "fork", "refuse"]) {
        const spec = start(`byte_equality_${mode}`)
        apply(spec, 1, "compress", compress("msg0001", "msg0001"))
        observe(spec, "before-lifecycle")
        if (mode === "restart") spec.actions.push({ op: "restart" })
        if (mode === "fork") spec.actions.push({ op: "fork", target: `ses_a1_${spec.name}_fork` })
        observe(spec, "after-lifecycle")
        spec.note =
            mode === "refuse"
                ? "M1 presentation repeat only; no preRender action. The isolated policy passage is byte_equality_refuse_runner in M2, not a completed-runner claim."
                : "Execute real archived v1 persistence reload/fork handler with independently constructed native messages; no worktree map, journal remap or reader may produce expected state."
        specs.push(spec)
    }
    for (const operation of ["prune", "extract-distill"] as const) {
        const spec = start(`region_${operation}`)
        // Keep a later genuine instruction, as in the native producer chronology.
        // This fixture's protectedTools=[] already admits the callback body; an
        // otherwise redundant promote returns 'already eligible' in real v1.
        const author = invocation(spec, "call_stage1").row
        author.seq = 6
        author.message.time = { created: 6, completed: 7 }
        instruction(spec, 5, true)
        apply(
            spec,
            1,
            operation,
            operation === "prune"
                ? prune("msg0003-task_result")
                : distill("msg0003-task_result", "callback product"),
        )
        observe(spec, "callback-body")
        spec.note =
            "Native subagent launch/callback content becomes v1's positively classified Task-start/Task-return pair, with genuine prt_ identities and the same child id. Only envelope vocabulary is reversed; actual v1 handlers produce the body edit. Fixture protectedTools=[] already admits this body; no fabricated or redundant promotion is used."
        specs.push(spec)
    }
    return specs
}

function compactionCases(): CaseSpec[] {
    const specs: CaseSpec[] = []
    const make = (name: string): CaseSpec => ({
        name,
        slice: "M1",
        oracle: "v1-parity",
        rows: [
            inputRow(0, `${name}_checkpoint`, "compaction", {
                status: "completed",
                reason: "manual",
                summary: "Native compaction summary",
            }),
            inputRow(1, `${name}_goal`, "user", { text: "Goal after native compaction" }),
            inputRow(2, `${name}_body`, "assistant", {
                content: [
                    { type: "text", text: "body retained only when preserved" },
                    inputTool("call_body"),
                ],
            }),
            inputRow(5, `${name}_stage1`, "assistant", {
                content: [inputTool("call_stage1", "compress", {}, "staged")],
            }),
            inputRow(8, `${name}_exec1`, "assistant", {
                content: [inputTool("call_exec1", "execute-management", {}, "applied")],
                tokens: usage(),
            }),
        ],
        actions: [],
        note: "Native checkpoint predates ICM enrollment. Native v1 is Uc0/As1/goal2/body3; Core is checkpoint0/goal1/body2. Empty summary still has a NONEMPTY checkpoint wrapper in actual v2 conversion.",
    })
    for (const variant of [
        "marker_start",
        "summary_start",
        "next_row_start",
        "s7_preserve_summary",
    ]) {
        const spec = make(`compaction_${variant}`)
        instruction(spec, 4, true)
        // Uc keeps its ordinary user hold. Promotion of the marker would test the
        // separate, non-addressable marker-removal difference instead of S1/S7.
        spec.actions.push({ op: "promote", refs: ["msg0002"] })
        apply(
            spec,
            1,
            "compress",
            compress(
                variant === "summary_start"
                    ? "msg0001"
                    : variant === "next_row_start"
                      ? "msg0002"
                      : "msg0000",
                "msg0003",
                1,
                variant === "s7_preserve_summary" ? { preserve: ["msg0001"] } : {},
            ),
        )
        observe(spec, "native-summary-operation", true)
        if (variant === "marker_start") {
            spec.oracle = "contract-only"
            spec.reason =
                "R-68 recorded host-representation difference: native v1 marker-start has no separate Core input/address; this Core counterpart is not counted as v1-parity."
            spec.wrapperBinding = { kind: "R68-marker" }
            spec.note +=
                " R68: keep actual native marker-start order as a witness. There is NO separate Core marker input: its Core counterpart is summary-start, wrapper,A. This is a known host difference, NOT a parity red."
        } else if (variant === "summary_start")
            spec.note +=
                " As-start hides As; admissible R carries the new block after the empty-summary wrapper."
        else if (variant === "next_row_start")
            spec.note += " Next-row start keeps As; carrier follows its unchanged wrapper."
        else spec.note += " S7 preserves As; carrier precedes its unchanged wrapper."
        specs.push(spec)
    }
    {
        const spec = make("compaction_r73_older_live_at_r")
        instruction(spec, 4, true)
        spec.actions.push({ op: "promote", refs: ["msg0002"] })
        const older = compress("msg0002", "msg0002")
        older.content.summary = "OLDER_B_AT_R"
        apply(spec, 1, "compress", older)
        observe(spec, "older-live-unhidden-unconsumed-b")
        next(spec, 2, 15)
        const newer = compress("msg0001", "msg0001", 2)
        newer.content.summary = "NEW_A_AS_ONLY"
        apply(spec, 2, "compress", newer)
        spec.wrapperBinding = { kind: "R73", afterBlock: 2 }
        observe(spec, "r73-wrapper-position", true)
        spec.note +=
            " R73: B remains live, unhidden and unconsumed at R when As-only A is authored. Freeze A at C: A,wrapper,B versus v1 marker,A,B. Accepted wrapper-position difference; A/B CONTENT order must not reverse."
        specs.push(spec)
    }
    for (const variant of ["same_author", "unsettled"]) {
        const name = `compaction_r74_${variant}`
        const spec: CaseSpec = {
            name,
            slice: "M1",
            oracle: "v1-parity",
            wrapperBinding: { kind: "R74", afterBlock: 1 },
            rows: [
                inputRow(0, `${name}_goal`, "user", {
                    text: "Manage the earlier summary, not this instruction.",
                }),
                inputRow(1, `${name}_checkpoint`, "compaction", {
                    status: "completed",
                    reason: "manual",
                    summary: "Native compaction summary",
                }),
                ...(variant === "unsettled"
                    ? [
                          inputRow(2, `${name}_running`, "assistant", {
                              time: { created: 2 },
                              content: [inputTool("call_running", "read", {}, "", "running")],
                          }),
                          inputRow(5, `${name}_stage1`, "assistant", {
                              content: [inputTool("call_stage1", "compress", {}, "staged")],
                          }),
                      ]
                    : []),
                inputRow(8, `${name}_exec1`, "assistant", {
                    content: [
                        ...(variant === "same_author"
                            ? [inputTool("call_stage1", "compress", {}, "staged")]
                            : []),
                        inputTool("call_exec1", "execute-management", {}, "applied"),
                    ],
                    tokens: usage(),
                }),
            ],
            actions: [],
            note:
                "Native checkpoint predates ICM enrollment. Native refs: goal0/Uc1/As2. As-only compression must use C once, before commit, because R is " +
                (variant === "same_author"
                    ? "the commit author row itself."
                    : "a stored but unsettled assistant/tool row.") +
                " R74 is an accepted wrapper-position difference, not content loss and not commit/refusal/fallback retry. Actual converter retains the nonempty wrapper with empty summary.",
        }
        apply(spec, 1, "compress", compress("msg0002", "msg0002"))
        observe(spec, "r74-precommit-anchor", true)
        specs.push(spec)
    }
    return specs
}

/** Pure specification assembly. It reads one frozen INPUT blob; it runs no ICM/C0/oracle. */
export function caseSpecs(): CaseSpec[] {
    const built = [
        ...ordinaryCases(),
        ...carrierCases(),
        ...rowCases(),
        ...floorCases(),
        ...contentCases(),
        ...lifecycleAndRegions(),
        ...Object.keys(suppliedContracts).map(contract),
    ]
    const byName = new Map(built.map((spec) => [spec.name, spec]))
    assert.equal(byName.size, built.length, "duplicate authored case")
    // Keep the surviving 92 frozen-input names/order/slices, without counting retirements as coverage.
    const ordered = [...inputs().values()].map((source) => {
        const spec = byName.get(source.name)
        assert.ok(spec, `missing authored operations/classification for ${source.name}`)
        assert.equal(spec.slice, source.slice)
        return spec
    })
    assert.equal(ordered.length, built.length, "unaccounted old-name case")
    const specs = [...ordered, ...compactionCases()]
    for (const name of preEnrollmentCheckpointCases) {
        const spec = specs.find((entry) => entry.name === name)
        assert.ok(spec, `missing pre-enrollment checkpoint reader case ${name}`)
        spec.checkpointClass = "native-before-enrollment"
        spec.note = `Native compaction rows are stored before ICM enrollment and all ICM commits; this is not /compact under an accepting owner. ${spec.note ?? ""}`
    }
    validateSpecs(specs)
    return specs
}

/** Content/schema checks only. These make no claim that an operation or compiler passed. */
export function validateSpecs(specs: readonly CaseSpec[]): void {
    assert.equal(specs.length, 99)
    assert.equal(new Set(specs.map((spec) => spec.name)).size, specs.length)
    for (const spec of specs) {
        if (spec.oracle === "contract-only")
            assert.ok(spec.reason, `${spec.name}: contract scope needs a reason`)
        if (spec.actions.some((action) => action.op === "core"))
            assert.equal(spec.oracle, "contract-only")
        if (spec.wrapperBinding) {
            assert.notEqual(
                spec.pendingM1f,
                true,
                `${spec.name}: M1f is integrated; no pending summary-operation input`,
            )
            if (spec.wrapperBinding.kind === "R68-marker")
                assert.equal(spec.wrapperBinding.afterBlock, undefined)
            else
                assert.ok(
                    Number.isInteger(spec.wrapperBinding.afterBlock) &&
                        spec.wrapperBinding.afterBlock! > 0,
                    `${spec.name}: explicit wrapper block required`,
                )
        }
        assert.equal(spec.name in retiredPart2Cases, false, "retired cases are not coverage")
        if (spec.checkpointClass === "native-before-enrollment") {
            assert.ok(
                spec.rows.some((row) => row.message.type === "compaction"),
                `${spec.name}: pre-enrollment checkpoint must already be stored`,
            )
            assert.equal(
                spec.actions.some(
                    (action) => action.op === "append" && action.row.message.type === "compaction",
                ),
                false,
                `${spec.name}: cannot append native compaction while owned`,
            )
        }
        const live = new Map(spec.rows.map((row) => [row.message.id, row]))
        assert.equal(live.size, spec.rows.length, `${spec.name}: duplicate initial row`)
        const keys = new Set<string>()
        for (const action of spec.actions) {
            if (action.op === "append") {
                assert.ok(!live.has(action.row.message.id), `${spec.name}: duplicate append`)
                live.set(action.row.message.id, action.row)
            } else if (action.op === "stage" || action.op === "execute") {
                const row = live.get(action.at.messageID)
                assert.ok(row, `${spec.name}: invocation row must already be stored`)
                const item = row.message.content?.find(
                    (part: any) => part.type === "tool" && part.id === action.at.callID,
                )
                assert.ok(item, `${spec.name}: invocation call must be stored`)
                assert.equal(item.name, action.op === "stage" ? action.tool : "execute-management")
                assert.deepEqual(
                    item.state.input,
                    action.op === "stage" ? action.args : {},
                    `${spec.name}: stored call INPUT differs from operation`,
                )
                if (action.op === "execute")
                    assert.ok(
                        row.message.tokens?.input > 0 && row.message.tokens.output > 0,
                        `${spec.name}: missing usage fixture`,
                    )
            } else if (action.op === "observe") {
                assert.ok(!keys.has(action.key), `${spec.name}: duplicate observation key`)
                keys.add(action.key)
                assert.ok(
                    !action.population || !action.convert,
                    `${spec.name}: unqualified explicit-population convert`,
                )
            }
        }
    }
    const old = specs.slice(0, 92)
    const conversions = old.flatMap((spec) =>
        spec.actions.filter((action) => action.op === "observe" && action.convert),
    )
    assert.equal(conversions.length, 24, "retain all reachable established conversion selections")
    assert.equal(
        old.filter((spec) =>
            spec.actions.some((action) => action.op === "observe" && action.convert),
        ).length,
        22,
    )
    assert.equal(specs.filter((spec) => spec.pendingM1f).length, 0)
    assert.equal(specs.filter((spec) => spec.name.startsWith("compaction_")).length, 7)
    assert.equal(
        specs.filter((spec) => spec.checkpointClass === "native-before-enrollment").length,
        preEnrollmentCheckpointCases.length,
    )
}
