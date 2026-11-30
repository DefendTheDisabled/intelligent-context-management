/**
 * M1b guard QA discriminators. SCRATCH asset, not source. Run from the icm3-m1b worktree:
 *   node --import tsx --import ./tests/xdg-isolate.mjs --test <this file>
 *
 * Owner: Partner-GPT / M1b guard QA.
 * Author: Assistant-Sonnet 2026-10-31T12:33-05:00 (clock-sourced), delegated test follow-on.
 * Edited by: Assistant-Sonnet 2026-10-31T13:01-05:00 - added B2/B4/C2, A6b/A6c/A4(iii,iv), ambiguity/parent/witness/state/order
 *   assertions after an in-memory mutation pass; import specifiers made extensionless so only the prefix needs rewriting.
 *
 * Families (missing-assertion cases from the guard inventory, groups A/B/C/E only):
 *   A shell result   : A0 control, A1 type/source (+ literal-undefined shellID/state, missing text), A2 prefix with the
 *                      shell row ABSENT, A4 shell-row identity (type, id, missing command), A5 command mismatch, A6 no closer /
 *                      no terminator / ambiguous closer, A7 overlap/empty, A8 callID identity, A9 persisted span mismatch
 *                      (Core path), A10 unparsed-shell diagnostic collector.
 *   B callbacks      : B2 single-source-text disjuncts, B3 exact precedence (sourceTaskCallId) + full witness, B4 reserved launch
 *                      (NC1 site, second witness), B5 child/parent identity (exact reason), B6 each envelope disjunct,
 *                      B7 a launch is consumed once + ambiguity refused, B8 legacy+native merge precedence.
 *   C RecordMeta     : C1 version, strict at EVERY strict object, every enum value (valid and invalid); C2 seq/id bounds.
 *   E policyRecords  : E1 equal boundary, E5b own-anchor fallback with no head, E6 hide outside, E7 masked body history,
 *                      plus documented-lineage local-rule cases (E2/E3/E4/E5a).
 *
 * Physical-control contract: every positive is paired with a confusable negative through the SAME callable. Anything a
 * mutant can make throw is captured as data (run) or wrapped in assert.doesNotReject / assert.rejects with a predicate,
 * so a kill is an ERR_ASSERTION and never an uncaught operational error.
 *
 * E tests are ICM METADATA tests only. Core v20 parity is NOT verified here; real P/U and U1 fixtures stay skipped
 * elsewhere. No alias/renderer is faked for non-carrier supersede.
 *
 * Integration (as tests/host-v2-discriminators.test.ts): every import below shares ONE absolute prefix (the worktree file
 * URL) and no specifier carries an extension; rewrite that prefix to "../" and nothing else. Checked in memory: with the
 * rewrite the file has 0 diagnostics under both tsconfig.typecheck.json and tsconfig.v2.json.
 */
import assert from "node:assert/strict"
import * as runtime from "@opencode/plugin/promise/acf-context"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, facts, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { createIcmV2SessionState } from "../lib/host/v2/session-state"
import { createSessionState } from "../lib/state/state"
import { defaultConfig } from "../lib/config"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { mapRows } from "../lib/host/v2/evidence"
import { shellResultSpan, shellCallID, USER_SHELL_PREFIX } from "../lib/host/v2/shell-rows"
import { classifyV2Callbacks } from "../lib/host/v2/async"
import {
    classifyAsyncCallbacks,
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    taskStartStubPrefix,
} from "../lib/messages/async-task-return"
import { CarrierMeta, RecordMeta } from "../lib/host/v2/records/meta"
import { policyRecords } from "../lib/host/v2/records/read"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"

/* ------------------------------------------------------------------ shared helpers */

/** Capture a callable's result OR its throw as data, so a mutant that throws fails an assertion, not the runner. */
const run = (fn: () => unknown): { value: unknown } | { threw: string } => {
    try {
        return { value: fn() }
    } catch (error) {
        const e = error as Error
        return { threw: `${e?.name}: ${e?.message}` }
    }
}
const NONE = { value: undefined }

/* ================================================================== A. shell result span (pure) */

const TAIL = "\n</shell>"
const hd = (shellID: string, state: string, command: string) =>
    `${USER_SHELL_PREFIX}<shell id="${shellID}" state="${state}" command="${command}">\n`
const sRow = (
    text: string | undefined,
    meta: Record<string, unknown> = {},
    over: Record<string, unknown> = {},
) => ({
    id: "msg_result",
    type: "synthetic",
    ...(text === undefined ? {} : { text }),
    metadata: { source: "shell", shellID: "S1", state: "completed", ...meta },
    ...over,
})
const sh = (shellID: string, command: string) => ({
    id: `msg_shell_${shellID}`,
    type: "shell",
    shellID,
    command,
})
const SPAN = (shellID: string, state: string, command: string, body: string) => {
    const head = hd(shellID, state, command)
    return {
        value: {
            callID: shellCallID(shellID),
            command,
            bodyStart: head.length,
            bodyEnd: head.length + body.length,
            head,
            tail: TAIL,
        },
    }
}
const VALID = hd("S1", "completed", "ls") + "hi" + TAIL
const LS_SPAN = SPAN("S1", "completed", "ls", "hi")
const LONG_BODY = "a body that is long enough" // longer than TAIL, so a missing terminator is not an overlap
const CLOSER_BODY = 'x">\ny' // contains the closer sequence the parser searches for

const shellCases: [string, any, any[], unknown][] = [
    ["A0 control: exact envelope, shell row absent", sRow(VALID), [], LS_SPAN],
    ["A0 control: exact envelope, matching shell row", sRow(VALID), [sh("S1", "ls")], LS_SPAN],
    [
        "A1 type: user-type row carrying exact shell text+metadata",
        sRow(VALID, {}, { type: "user" }),
        [],
        NONE,
    ],
    ["A1 type (shell row present)", sRow(VALID, {}, { type: "user" }), [sh("S1", "ls")], NONE],
    [
        "A1 source: subagent source with exact shell text",
        sRow(VALID, { source: "subagent" }),
        [],
        NONE,
    ],
    [
        "A1c shellID: metadata lacks shellID, text literally says id=undefined",
        sRow(hd("undefined", "completed", "ls") + "hi" + TAIL, { shellID: undefined }),
        [],
        NONE,
    ],
    [
        // CP-ctx-101 (M1b S03): a wrapper whose id is unset is skipped, so `undefined` alone no longer
        // reaches the type check; a defined non-string shellID still must be refused.
        "A1c shellID: metadata shellID is a number, text says id=5",
        sRow(hd("5", "completed", "ls") + "hi" + TAIL, { shellID: 5 }),
        [],
        NONE,
    ],
    [
        "A1d state: metadata lacks state, text literally says state=undefined",
        sRow(hd("S1", "undefined", "ls") + "hi" + TAIL, { state: undefined }),
        [],
        NONE,
    ],
    ["A1e text: row carries no text", sRow(undefined), [], NONE],
    [
        "A2 prefix id, shell row ABSENT: tag id differs from metadata.shellID",
        sRow(hd("S2", "completed", "ls") + "hi" + TAIL),
        [],
        NONE,
    ],
    [
        "A2 prefix state, shell row ABSENT: tag state differs from metadata.state",
        sRow(hd("S1", "cancelled", "ls") + "hi" + TAIL),
        [],
        NONE,
    ],
    [
        "A2 prefix producer line, shell row ABSENT: agent line instead of the user line",
        sRow(
            VALID.replace(
                USER_SHELL_PREFIX,
                "The following shell command was executed by the agent:\n",
            ),
        ),
        [],
        NONE,
    ],
    [
        "A4 identity (i): two shell rows, the matching one is second",
        sRow(VALID),
        [sh("OTHER", "pwd"), sh("S1", "ls")],
        LS_SPAN,
    ],
    [
        "A4 identity (ii): only a different shell row exists and its command differs",
        sRow(hd("S1", "completed", "pwd") + "hi" + TAIL),
        [sh("OTHER", "ls")],
        SPAN("S1", "completed", "pwd", "hi"),
    ],
    [
        "A5 command mismatch: matching shell row says ls, tag says pwd",
        sRow(hd("S1", "completed", "pwd") + "hi" + TAIL),
        [sh("S1", "ls")],
        NONE,
    ],
    [
        "A6 no closer, shell row ABSENT",
        sRow(`${USER_SHELL_PREFIX}<shell id="S1" state="completed" command="ls${TAIL}`),
        [],
        NONE,
    ],
    [
        "A7 overlap (single newline shared by closer and tail), shell row absent",
        sRow(`${USER_SHELL_PREFIX}<shell id="S1" state="completed" command="ls">${TAIL}`),
        [],
        NONE,
    ],
    [
        "A7 overlap, matching shell row present",
        sRow(`${USER_SHELL_PREFIX}<shell id="S1" state="completed" command="ls">${TAIL}`),
        [sh("S1", "ls")],
        NONE,
    ],
    [
        "A7 empty body (two newlines) is allowed, shell row absent",
        sRow(hd("S1", "completed", "ls") + TAIL),
        [],
        SPAN("S1", "completed", "ls", ""),
    ],
    [
        "A7 empty body is allowed, matching shell row present",
        sRow(hd("S1", "completed", "ls") + TAIL),
        [sh("S1", "ls")],
        SPAN("S1", "completed", "ls", ""),
    ],
    // A body of at least tail.length chars, so the overlap check cannot shadow a missing terminator.
    [
        "A6b no tail terminator, long body, shell row absent",
        sRow(hd("S1", "completed", "ls") + LONG_BODY),
        [],
        NONE,
    ],
    [
        "A6b no tail terminator, long body, matching shell row present",
        sRow(hd("S1", "completed", "ls") + LONG_BODY),
        [sh("S1", "ls")],
        NONE,
    ],
    [
        "A6b control: the same long body with its terminator",
        sRow(hd("S1", "completed", "ls") + LONG_BODY + TAIL),
        [],
        SPAN("S1", "completed", "ls", LONG_BODY),
    ],
    [
        "A6c ambiguous closer: the body contains the closer sequence, shell row ABSENT",
        sRow(hd("S1", "completed", "ls") + CLOSER_BODY + TAIL),
        [],
        NONE,
    ],
    [
        "A6c control: the same body with the matching shell row present (head is exact, so unambiguous)",
        sRow(hd("S1", "completed", "ls") + CLOSER_BODY + TAIL),
        [sh("S1", "ls")],
        SPAN("S1", "completed", "ls", CLOSER_BODY),
    ],
    [
        "A4 identity (iii): a non-shell row carrying the same shellID and another command is ignored",
        sRow(VALID),
        [{ id: "msg_other", type: "user", shellID: "S1", command: "pwd" }],
        LS_SPAN,
    ],
    [
        "A4 identity (iv): the matching shell row has no string command, so the closer is parsed",
        sRow(VALID),
        [{ id: "msg_shell_S1", type: "shell", shellID: "S1" }],
        LS_SPAN,
    ],
]

test("M1b-A shell discriminators: A0/A1/A1c/A1d/A1e/A2/A4/A5/A6/A7 (table-driven, positive+negative per callable)", () => {
    for (const [name, row, rows, expected] of shellCases)
        assert.deepEqual(
            run(() => shellResultSpan(row as any, rows as any)),
            expected,
            name,
        )
})

test("M1b-A8 shell callID comes from shellID content, never the row id", () => {
    const callIDs = run(() => [
        shellResultSpan(sRow(VALID, {}, { id: "msg_r1" }) as any, [])?.callID,
        shellResultSpan(sRow(VALID, {}, { id: "msg_r2" }) as any, [])?.callID,
        shellResultSpan(
            sRow(
                hd("S9", "completed", "ls") + "hi" + TAIL,
                { shellID: "S9" },
                { id: "msg_r1" },
            ) as any,
            [],
        )?.callID,
    ])
    assert.deepEqual(callIDs, {
        value: [shellCallID("S1"), shellCallID("S1"), shellCallID("S9")],
    })
    assert.notEqual(shellCallID("S1"), shellCallID("S9"))
    assert.match(shellCallID("S1"), /^sh[0-9a-f]{22}$/)
})

/* ---------------------------------------------------------------- A9 / A10 (Core path) */

const logger = (sink?: unknown[][]) =>
    ({
        info() {},
        debug() {},
        error() {},
        warn: (...args: unknown[]) => void sink?.push(args),
    }) as any
const config = () => {
    const value: any = structuredClone(defaultConfig)
    value.contextAwareness.stepProtection = 0
    return value
}
const id = (name: string) => `msg_${name}` as any
const row = (seq: number, name: string, type: string, extra: Record<string, unknown> = {}) => ({
    seq,
    message: decodeRow({
        id: id(name),
        type,
        time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
        ...(type === "assistant"
            ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] }
            : {}),
        ...extra,
    } as any),
})
const toolItem = (callID: string, name: string, input: Record<string, unknown> = {}) => ({
    type: "tool",
    id: callID,
    name,
    state: { status: "completed", input, content: [{ type: "text", text: "out" }] },
    time: { created: 2, completed: 3 },
})
const slot = () => {
    const value: any = createIcmV2SessionState()
    value.policy = createSessionState()
    value.policy.sessionId = SESSION
    value.policy.contextAwareness.managementPhaseActive = true
    return value
}
async function setup(rows: any[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, labels: null, owns: async () => true } as any)
    await core.drive.enroll(facts())
    return core
}

const SHELL_ID = "sh_disc"
const COMMAND = "echo hi"
const BODY = "hi"
const userHead = hd(SHELL_ID, "completed", COMMAND)
const goodText = userHead + BODY + TAIL
const shellRows = (
    resultText: string,
    resultMeta: Record<string, unknown> = {
        source: "shell",
        shellID: SHELL_ID,
        state: "completed",
    },
) => [
    row(1, "goal", "user", { text: "goal" }),
    row(2, "shell", "shell", {
        shellID: SHELL_ID,
        command: COMMAND,
        status: "exited",
        exit: 0,
        metadata: { background: true },
        time: { created: 2, completed: 3 },
        output: { output: BODY, cursor: BODY.length, size: BODY.length, truncated: false },
    }),
    row(3, "result", "synthetic", { text: resultText, metadata: resultMeta }),
    row(5, "stage", "assistant", { content: [toolItem("call_STAGE", "prune", { ids: ["x"] })] }),
    row(8, "execute", "assistant", { content: [toolItem("call_EXECUTE", "execute-management")] }),
]

/** A fixture-only Core commit: a hand-written record, so the READER guard is the only subject. */
async function committed(record: Record<string, unknown>) {
    const core = await setup(shellRows(goodText))
    const view = await core.domain.view(SESSION, { presented: false })
    const result = await core.domain.commit(SESSION, {
        base: view.revision,
        author: { kind: "tool-call", messageID: id("execute"), callID: "call_EXECUTE" },
        records: [record as any],
    })
    assert.equal(
        result.ok,
        true,
        `fixture commit must be accepted by Core: ${JSON.stringify(result)}`,
    )
    return core
}
const spanRecord = (meta: Record<string, unknown> = {}) => ({
    id: "sh1",
    kind: "replace",
    target: { messageID: id("result") },
    field: "text",
    value: userHead + "kept findings" + TAIL,
    meta: {
        v: 2,
        kind: "tool",
        source: "extract-distill",
        form: "extract-distill",
        authored: { seq: 5, callId: "call_STAGE" },
        origin: "shell-result",
        bodyStart: userHead.length,
        bodyEnd: userHead.length + BODY.length,
        ...meta,
    },
})
const refusedAs = (recordID: string, detail: RegExp) => (error: any) => {
    assert.ok(
        error instanceof CoreRecordReadRefusal,
        `expected CoreRecordReadRefusal, got ${error?.name}: ${error?.message}`,
    )
    assert.equal(error.recordID, recordID)
    assert.match(error.detail, detail)
    return true
}

test("M1b-A9 persisted shell span: exact offsets read back; any mismatch is a typed refusal (through readPolicyView)", async () => {
    // positive: the SAME callable with exact persisted offsets
    const good = await committed(spanRecord())
    let read: any
    await assert.doesNotReject(async () => {
        read = await readPolicyView(good.domain, SESSION, slot(), config(), logger())
    })
    const revisions = read.basis.history.graph.outputs.revisions[shellCallID(SHELL_ID)]?.revisions
    assert.deepEqual(
        revisions?.map((revision: any) => [revision.source, revision.representation]),
        [["extract-distill", { kind: "extract-distill", text: "kept findings" }]],
        "body is sliced out of the frozen row text by the persisted offsets",
    )
    assert.equal(read.basis.mapped.shells.get(id("result"))?.bodyStart, userHead.length)
    // negatives: one persisted offset differs from the re-derived span
    const offsets: [string, Record<string, unknown>][] = [
        ["bodyStart +1", { bodyStart: userHead.length + 1 }],
        ["bodyStart -1", { bodyStart: userHead.length - 1 }],
        ["bodyEnd +1", { bodyEnd: userHead.length + BODY.length + 1 }],
        ["bodyEnd -1", { bodyEnd: userHead.length + BODY.length - 1 }],
        ["bodyStart absent", { bodyStart: undefined }],
        ["bodyEnd absent", { bodyEnd: undefined }],
    ]
    for (const [name, meta] of offsets) {
        const core = await committed(spanRecord(meta))
        await assert.rejects(
            () => readPolicyView(core.domain, SESSION, slot(), config(), logger()),
            refusedAs("sh1", /shell span does not resolve/),
            name,
        )
    }
    // negative: origin shell-result on a record whose target row has no recognized shell span at all
    const bogus = await committed({
        ...spanRecord({ bodyStart: 1, bodyEnd: 2 }),
        target: { messageID: id("stage"), callID: "call_STAGE" },
        field: "tool.output",
        value: "reduced",
    })
    await assert.rejects(
        () => readPolicyView(bogus.domain, SESSION, slot(), config(), logger()),
        refusedAs("sh1", /shell span does not resolve/),
        "no span for the target row",
    )
})

test("M1b-A10 unparsed user-shell diagnostic collector: warns once with rowID only; plain notifications never warn", async () => {
    const userLookalike = {
        ...sRow(USER_SHELL_PREFIX + "malformed"),
        id: "msg_lookalike",
        type: "user",
        time: { created: 1 },
    }
    let pure!: ReturnType<typeof mapRows>
    assert.doesNotThrow(() => {
        pure = mapRows(
            SESSION,
            [userLookalike],
            [{ seq: 1, id: "msg_lookalike" as any, type: "user", keepOnly: false, ordinal: 0 }],
        )
    })
    assert.deepEqual(
        pure.unparsedShells,
        [],
        "a user lookalike is not a malformed synthetic producer result",
    )
    const plainAgent = `<shell id="${SHELL_ID}" state="completed">\nbackground completion notice\n</shell>`
    const plainRestart = `<shell id="${SHELL_ID}" state="completed">\nrestart notice\n</shell>`
    // CP-ctx-101 C9: Core since the v2.4.3 merge (b418ce8acc, shell/result.ts::notification).
    const newHead = `${USER_SHELL_PREFIX}<background-result kind="shell" id="${SHELL_ID}" state="completed" command="${COMMAND}">\n`
    const newTail = "\n</background-result>"
    const newGood = newHead + BODY + newTail
    const newPlainAgent = `<background-result kind="shell" id="${SHELL_ID}" state="completed" command="${COMMAND}">\nbackground completion notice${newTail}`
    const variants: [
        string,
        string,
        Record<string, unknown> | undefined,
        "valid" | "malformed" | "plain",
    ][] = [
        ["valid user shell", goodText, undefined, "valid"],
        [
            "malformed: command attribute continues after the closing quote",
            goodText.replace(`command="${COMMAND}">\n`, `command="${COMMAND}" malformed\n`),
            undefined,
            "malformed",
        ],
        ["malformed: envelope lacks its closing tag", userHead + BODY, undefined, "malformed"],
        ["agent background completion (plain notification)", plainAgent, undefined, "plain"],
        ["restart notice (plain notification)", plainRestart, undefined, "plain"],
        ["valid user shell (background-result wrapper)", newGood, undefined, "valid"],
        ["malformed: background-result lacks its closing tag", newHead + BODY, undefined, "malformed"],
        ["malformed: background-result opened, shell closed", newHead + BODY + TAIL, undefined, "malformed"],
        ["malformed: shell opened, background-result closed", userHead + BODY + newTail, undefined, "malformed"],
        [
            "malformed: background-result of another kind",
            newGood.replace('kind="shell"', 'kind="codemode"'),
            undefined,
            "malformed",
        ],
        ["agent background completion (background-result, plain)", newPlainAgent, undefined, "plain"],
        [
            "user-producer text under a non-shell source",
            goodText,
            { source: "subagent", shellID: SHELL_ID, state: "completed" },
            "plain",
        ],
    ]
    for (const [name, text, meta, kind] of variants) {
        const sink: unknown[][] = []
        const core = await setup(shellRows(text, meta))
        const state = slot()
        let read: any
        await assert.doesNotReject(async () => {
            read = await readPolicyView(core.domain, SESSION, state, config(), logger(sink))
        }, name)
        const flagged = sink.filter((args) =>
            args.some(
                (arg) => typeof arg === "object" && arg !== null && "rowID" in (arg as object),
            ),
        )
        const message = read.rawMessages.find((item: any) => item.info.id === id("result"))
        const reachable = [...state.policy.manageableIdMap.values()].includes(shellCallID(SHELL_ID))
        assert.deepEqual(
            read.basis.mapped.unparsedShells,
            kind === "malformed" ? [id("result")] : [],
            name,
        )
        if (kind === "malformed") {
            assert.equal(flagged.length, 1, `${name}: exactly one diagnostic`)
            assert.deepEqual(
                flagged[0].filter((arg) => typeof arg === "object"),
                [{ rowID: id("result") }],
                name,
            )
            const logged = JSON.stringify(flagged[0])
            assert.ok(
                !logged.includes(COMMAND) && !logged.includes("malformed"),
                `${name}: no command/text in the log`,
            )
        } else assert.equal(flagged.length, 0, `${name}: no parse diagnostic`)
        // message-scale is unchanged unless the span parsed: only the valid row has body reach
        assert.equal(read.basis.mapped.shells.has(id("result")), kind === "valid", name)
        assert.equal(message.info.role, kind === "valid" ? "assistant" : "user", name)
        assert.equal(
            message.parts.some((part: any) => part.type === "tool"),
            kind === "valid",
            name,
        )
        assert.equal(reachable, kind === "valid", `${name}: body reach`)
        assert.ok(
            state.policy.messageRefs.byRawId.has(id("result")),
            `${name}: still addressable at message scale`,
        )
    }
})

/* ================================================================== B. callback correlation (pure) */

const SES = "S"
const ABSENT = Symbol("absent")
const env = (child: string, state: string, desc: string, body: string) =>
    `<subagent sessionID="${child}" state="${state}" description="${desc}">\n${body}\n</subagent>`
const launch = (name: string, o: { notif?: string; child?: string } = {}) => ({
    info: { id: name, sessionID: SES, role: "assistant", time: { created: 1 } },
    parts: [
        {
            id: `${name}#1`,
            type: "tool",
            callID: `call_${name}`,
            tool: "subagent",
            state: {
                status: "completed",
                input: {},
                metadata: {
                    status: "running",
                    ...(o.child ? { sessionID: o.child } : {}),
                    ...(o.notif ? { notificationID: o.notif } : {}),
                },
            },
        },
    ],
    host: { row: { id: name, type: "assistant" } },
})
const cb = (
    name: string,
    o: { child?: string; state?: string; desc?: string | null | typeof ABSENT; text?: string } = {},
) => {
    const state = o.state ?? "completed"
    const desc = o.desc === undefined ? "d" : o.desc
    return {
        info: { id: name, sessionID: SES, role: "user", time: { created: 2 } },
        parts: [
            {
                id: `${name}#0`,
                type: "text",
                text: o.text ?? env(o.child ?? "C1", state, String(desc), "body"),
            },
        ],
        host: {
            row: {
                id: name,
                type: "synthetic",
                metadata: { source: "subagent", ...(o.child ? { childID: o.child } : {}), state },
                ...(desc === ABSENT ? {} : { description: desc }),
            },
        },
    }
}
const seen = (map: ReadonlyMap<string, any>, name: string) => {
    const v = map.get(name)
    if (!v) return { kind: "absent" }
    return v.kind === "classified"
        ? {
              kind: "classified",
              call: v.value.sourceTaskCallId,
              witnessCall: v.witness.sourceTaskCallId,
              child: v.value.childSessionId,
              tag: v.value.regionTag,
              state: v.value.state,
              body: [v.value.bodyStart, v.value.bodyEnd],
          }
        : { kind: "not-classified", reason: v.reason }
}
const classify = (messages: any[], names: string[]) =>
    run(() => {
        const map = classifyV2Callbacks(messages as any)
        return Object.fromEntries(names.map((name) => [name, seen(map, name)]))
    })
const OK = (
    call: string,
    child: string,
    body: [number, number],
    tag = "task_result",
    state = "completed",
) => ({
    kind: "classified",
    call,
    witnessCall: call,
    child,
    tag,
    state,
    body,
})
const NC = (reason: string) => ({ kind: "not-classified", reason })
const preLen = (child: string, state: string, desc: string) =>
    env(child, state, desc, "").indexOf("\n") + 1
const bodyAt = (child: string, state: string, desc: string, body: string): [number, number] => [
    preLen(child, state, desc),
    preLen(child, state, desc) + body.length,
]
const NATIVE_BODY = bodyAt("C1", "completed", "d", "body")

test("M1b-B3 exact claim outranks the child fallback (assert sourceTaskCallId, kind is unchanged by the mutant)", () => {
    const exact = launch("A", { notif: "cb1", child: "C1" })
    const fallback = launch("B", { child: "C1" })
    const callback = cb("cb1", { child: "C1" })
    for (const [name, messages] of [
        ["exact launch first", [exact, fallback, callback]],
        ["fallback launch first", [fallback, exact, callback]],
    ] as const)
        assert.deepEqual(
            classify([...messages], ["cb1"]),
            { value: { cb1: OK("call_A", "C1", NATIVE_BODY) } },
            name,
        )
    // confusable positive through the same path: with no exact claim the fallback launch pairs
    assert.deepEqual(
        classify([fallback, cb("cbX", { child: "C1" })], ["cbX"]),
        { value: { cbX: OK("call_B", "C1", NATIVE_BODY) } },
        "fallback pairs when no exact claim exists",
    )
    // the whole classified result, witness included, is the contract later re-validation compares against
    assert.deepEqual(
        run(() => classifyV2Callbacks([exact, callback] as any).get("cb1")),
        {
            value: {
                kind: "classified",
                value: {
                    kind: "async-task-return",
                    state: "completed",
                    regionTag: "task_result",
                    childSessionId: "C1",
                    sourceTaskCallId: "call_A",
                    bodyStart: NATIVE_BODY[0],
                    bodyEnd: NATIVE_BODY[1],
                },
                witness: {
                    parentSessionId: SES,
                    parentMessageId: "cb1",
                    partId: "cb1#0",
                    childSessionId: "C1",
                    sourceTaskCallId: "call_A",
                    canonicalTextSha256: createHash("sha256")
                        .update(env("C1", "completed", "d", "body"))
                        .digest("hex"),
                    pairing: "one-to-one",
                    trustBoundary: "cooperative-plugin",
                },
            },
        },
        "full classified result and witness",
    )
})

test("M1b-B4 a launch reserved by its own present callback is invisible to the child fallback (second witness for the NC1 site)", () => {
    assert.deepEqual(
        classify(
            [
                launch("A", { notif: "cbA", child: "C1" }),
                cb("cbX", { child: "C1" }),
                cb("cbA", { child: "C1" }),
            ],
            ["cbX", "cbA"],
        ),
        { value: { cbX: NC("unpaired-none-or-ambiguous"), cbA: OK("call_A", "C1", NATIVE_BODY) } },
        "an orphan callback of the same child cannot take the launch reserved for cbA",
    )
    assert.deepEqual(
        classify([launch("A", { child: "C1" }), cb("cbX", { child: "C1" })], ["cbX"]),
        { value: { cbX: OK("call_A", "C1", NATIVE_BODY) } },
        "control: a launch that no callback reserves is available to the child fallback",
    )
})

test("M1b-B5 child identity: mismatch and missing child assert the exact reason (and flip the kind where possible)", () => {
    const L = launch("L", { notif: "cb1", child: "C1" })
    assert.deepEqual(
        classify(
            [L, cb("cb1", { child: "C2", text: env("C1", "completed", "d", "body") })],
            ["cb1"],
        ),
        { value: { cb1: NC("callback-source-mismatch") } },
        "callback.childID differs from the launch receipt",
    )
    assert.deepEqual(
        classify([L, cb("cb1", { child: "C1" })], ["cb1"]),
        { value: { cb1: OK("call_L", "C1", NATIVE_BODY) } },
        "control: agreeing child classifies",
    )
    const noChild = launch("L", { notif: "cb1" })
    assert.deepEqual(
        classify([noChild, cb("cb1", { text: env("C1", "completed", "d", "body") })], ["cb1"]),
        { value: { cb1: NC("callback-source-mismatch") } },
        "no child on the launch and none on the callback",
    )
    assert.deepEqual(
        classify(
            [noChild, cb("cb1", { text: env("undefined", "completed", "d", "body") })],
            ["cb1"],
        ),
        { value: { cb1: NC("callback-source-mismatch") } },
        "literal sessionID=undefined must not classify",
    )
    assert.deepEqual(
        classify([noChild, cb("cb1", { child: "C1" })], ["cb1"]),
        { value: { cb1: OK("call_L", "C1", NATIVE_BODY) } },
        "control: the callback supplies the child when the launch has none",
    )
    // the launch must belong to the callback's own session: identical in every other respect
    const foreign: any = launch("L", { notif: "cb1", child: "C1" })
    foreign.info.sessionID = "S2"
    assert.deepEqual(
        classify([foreign, cb("cb1", { child: "C1" })], ["cb1"]),
        { value: { cb1: NC("callback-source-mismatch") } },
        "a launch from another parent session never pairs",
    )
    assert.deepEqual(
        classify([launch("L", { notif: "cb1", child: "C1" }), cb("cb1", { child: "C1" })], ["cb1"]),
        { value: { cb1: OK("call_L", "C1", NATIVE_BODY) } },
        "control: the same launch in the callback's own session pairs",
    )
})

test("M1b-B2 a callback is exactly one text part whose id is row#0 (each disjunct; otherwise-valid controls)", () => {
    const L = launch("L", { notif: "cb1", child: "C1" })
    const good: any = cb("cb1", { child: "C1" })
    const text = good.parts[0]
    const withParts = (parts: any[]) => ({ ...good, parts })
    const bad: [string, any][] = [
        ["two parts", withParts([text, { id: "cb1#1", type: "text", text: "extra" }])],
        ["no parts", withParts([])],
        ["first part is not text", withParts([{ ...text, type: "tool" }])],
        ["part id is not row#0", withParts([{ ...text, id: "cb1#1" }])],
    ]
    for (const [name, callback] of bad)
        assert.deepEqual(
            classify([L, callback], ["cb1"]),
            { value: { cb1: NC("callback-not-single-source-text") } },
            name,
        )
    assert.deepEqual(
        classify([L, withParts([text])], ["cb1"]),
        { value: { cb1: OK("call_L", "C1", NATIVE_BODY) } },
        "control: exactly one text part with id row#0",
    )
})

test("M1b-B6 envelope: each disjunct (state, description, prefix, suffix, overlap) is refused with the exact reason", () => {
    const L = launch("L", { notif: "cb1", child: "C1" })
    const bad: [string, any][] = [
        [
            "state running",
            cb("cb1", { child: "C1", state: "running", text: env("C1", "running", "d", "body") }),
        ],
        [
            "state failed",
            cb("cb1", { child: "C1", state: "failed", text: env("C1", "failed", "d", "body") }),
        ],
        [
            "description null",
            cb("cb1", { child: "C1", desc: null, text: env("C1", "completed", "null", "body") }),
        ],
        [
            "description absent",
            cb("cb1", {
                child: "C1",
                desc: ABSENT,
                text: env("C1", "completed", "undefined", "body"),
            }),
        ],
        [
            "prefix mismatch (good suffix)",
            cb("cb1", { child: "C1", text: env("C1", "completed", "OTHER", "body") }),
        ],
        [
            "suffix mismatch (good prefix)",
            cb("cb1", {
                child: "C1",
                text: env("C1", "completed", "d", "body").replace("</subagent>", "</subagentX>"),
            }),
        ],
        [
            "overlap (prefix and suffix share the newline)",
            cb("cb1", {
                child: "C1",
                text: `<subagent sessionID="C1" state="completed" description="d">\n</subagent>`,
            }),
        ],
    ]
    for (const [name, callback] of bad)
        assert.deepEqual(
            classify([L, callback], ["cb1"]),
            { value: { cb1: NC("v2-envelope-mismatch") } },
            name,
        )
    const good: [string, any, unknown][] = [
        [
            "empty body (two newlines) is allowed",
            cb("cb1", {
                child: "C1",
                text: `<subagent sessionID="C1" state="completed" description="d">\n\n</subagent>`,
            }),
            OK("call_L", "C1", bodyAt("C1", "completed", "d", ""), "task_result"),
        ],
        [
            "state error",
            cb("cb1", { child: "C1", state: "error", text: env("C1", "error", "d", "body") }),
            OK("call_L", "C1", bodyAt("C1", "error", "d", "body"), "task_error", "error"),
        ],
        [
            "state cancelled",
            cb("cb1", {
                child: "C1",
                state: "cancelled",
                text: env("C1", "cancelled", "d", "body"),
            }),
            OK("call_L", "C1", bodyAt("C1", "cancelled", "d", "body"), "task_error", "cancelled"),
        ],
    ]
    for (const [name, callback, expected] of good)
        assert.deepEqual(classify([L, callback], ["cb1"]), { value: { cb1: expected } }, name)
})

test("M1b-B7 a launch is consumed once: a second valid callback cannot reuse it, independent launches still pair", () => {
    assert.deepEqual(
        classify(
            [launch("L", { child: "C1" }), cb("cbA", { child: "C1" }), cb("cbB", { child: "C1" })],
            ["cbA", "cbB"],
        ),
        { value: { cbA: OK("call_L", "C1", NATIVE_BODY), cbB: NC("unpaired-none-or-ambiguous") } },
    )
    assert.deepEqual(
        classify(
            [
                launch("L1", { child: "C1" }),
                launch("L2", { child: "C2" }),
                cb("cbA", { child: "C1" }),
                cb("cbB", { child: "C2", text: env("C2", "completed", "d", "body") }),
            ],
            ["cbA", "cbB"],
        ),
        { value: { cbA: OK("call_L1", "C1", NATIVE_BODY), cbB: OK("call_L2", "C2", NATIVE_BODY) } },
        "control: two launches, two callbacks, no cross-consumption",
    )
    // ambiguity is refused, never first-wins: two launches claim one notification, or share one child
    assert.deepEqual(
        classify(
            [
                launch("L1", { notif: "cb1", child: "C1" }),
                launch("L2", { notif: "cb1", child: "C1" }),
                cb("cb1", { child: "C1" }),
            ],
            ["cb1"],
        ),
        { value: { cb1: NC("unpaired-none-or-ambiguous") } },
        "two launches claim the same notification",
    )
    assert.deepEqual(
        classify(
            [
                launch("L1", { child: "C1" }),
                launch("L2", { child: "C1" }),
                cb("cbA", { child: "C1" }),
            ],
            ["cbA"],
        ),
        { value: { cbA: NC("unpaired-none-or-ambiguous") } },
        "two fallback launches share the callback's child",
    )
    assert.deepEqual(
        classify(
            [launch("L1", { notif: "cb1", child: "C1" }), cb("cb1", { child: "C1" })],
            ["cb1"],
        ),
        { value: { cb1: OK("call_L1", "C1", NATIVE_BODY) } },
        "control: a single claiming launch pairs",
    )
    // a refused callback does not consume the launch it addressed (second witness for the NC2 site)
    assert.deepEqual(
        classify(
            [
                launch("L", { child: "C1" }),
                cb("cbBad", {
                    child: "C1",
                    state: "running",
                    text: env("C1", "running", "d", "body"),
                }),
                cb("cbGood", { child: "C1" }),
            ],
            ["cbBad", "cbGood"],
        ),
        { value: { cbBad: NC("v2-envelope-mismatch"), cbGood: OK("call_L", "C1", NATIVE_BODY) } },
        "a refused callback leaves the launch available to the next valid one",
    )
})

const LEG = "C0"
const legacyLaunch = (host: boolean) => ({
    info: { id: "msg_llaunch", sessionID: SES, role: "assistant", time: { created: 1 } },
    parts: [
        {
            id: "prt_launch",
            messageID: "msg_llaunch",
            sessionID: SES,
            type: "tool",
            callID: "call_LEG",
            tool: "task",
            state: {
                status: "completed",
                input: { description: "legacy work" },
                output: taskStartStubPrefix(LEG) + "</task>",
                title: "",
                metadata: { background: true, sessionId: LEG, jobId: LEG, parentSessionId: SES },
                time: { start: 1, end: 2 },
            },
        },
    ],
    ...(host ? { host: { row: { id: "msg_llaunch", type: "assistant" } } } : {}),
})
const legacyCallback = (host: boolean) => ({
    info: { id: "msg_lcb", sessionID: SES, role: "user", time: { created: 2 } },
    parts: [
        {
            id: "prt_lcb",
            messageID: "msg_lcb",
            sessionID: SES,
            type: "text",
            text:
                callbackEnvelopePrefix(LEG, "completed") +
                "body" +
                callbackEnvelopeSuffix("completed"),
            synthetic: true,
        },
    ],
    ...(host
        ? {
              host: {
                  row: {
                      id: "msg_lcb",
                      type: "synthetic",
                      metadata: { source: "subagent", childID: LEG, state: "completed" },
                      description: "legacy work",
                  },
              },
          }
        : {}),
})
const merged = (messages: any[], names: string[]) =>
    run(() => {
        const map = classifyAsyncCallbacks(messages as any) as ReadonlyMap<string, any>
        return Object.fromEntries(
            names.map((name) => {
                const v = map.get(name)
                return [
                    name,
                    !v
                        ? { kind: "absent" }
                        : v.kind === "classified"
                          ? {
                                kind: "classified",
                                child: v.value.childSessionId,
                                call: v.witness.sourceTaskCallId,
                            }
                          : { kind: "not-classified", reason: v.reason },
                ]
            }),
        )
    })

test("M1b-B8 mixed merge: legacy rows keep legacy results, native rows get V2 results, and V2 wins on host rows", () => {
    assert.deepEqual(
        merged(
            [
                legacyLaunch(false),
                legacyCallback(false),
                launch("N", { notif: "cbN", child: "CN" }),
                cb("cbN", { child: "CN", text: env("CN", "completed", "d", "body") }),
            ],
            ["msg_lcb", "cbN"],
        ),
        {
            value: {
                msg_lcb: { kind: "classified", child: LEG, call: "call_LEG" },
                cbN: { kind: "classified", child: "CN", call: "call_N" },
            },
        },
        "both classifiers contribute",
    )
    // The same legacy-shaped pair WITHOUT host rows is classified by the legacy classifier ...
    assert.deepEqual(
        merged([legacyLaunch(false), legacyCallback(false)], ["msg_lcb"]),
        { value: { msg_lcb: { kind: "classified", child: LEG, call: "call_LEG" } } },
        "control: legacy classifier alone classifies the pair",
    )
    // ... but once the callback is a host row, the V2 verdict (part id is not row#0) overrides the legacy one.
    assert.deepEqual(
        merged([legacyLaunch(true), legacyCallback(true)], ["msg_lcb"]),
        {
            value: {
                msg_lcb: { kind: "not-classified", reason: "callback-not-single-source-text" },
            },
        },
        "host row: V2 verdict overrides the legacy classification",
    )
})

/* ================================================================== C. RecordMeta schema (pure) */

const FULL: any = {
    v: 2,
    kind: "exact-compress",
    blockId: 1,
    authored: { seq: 2, callId: "call_a" },
    executor: "call_e",
    edgeOrder: 0,
    range: { startSeq: 1, endSeq: 3 },
    direct: [[1, 3]],
    preserve: [{ callId: "call_p", parentSeq: 1, reason: "authored-preserve" }],
    effects: [
        {
            callId: "call_f",
            parentSeq: 1,
            disposition: "surviving-revision",
            parentBases: ["authored-retained"],
        },
    ],
    source: "prune",
    form: "prune",
    region: { seq: 4, tag: "task_result" },
    origin: "shell-result",
    bodyStart: 0,
    bodyEnd: 1,
    counter: "counter",
    basis: "token",
    tier: "caution",
    withheldTokens: 3,
}
const fresh = () => structuredClone(FULL)
const getAt = (object: any, path: (string | number)[]) =>
    path.reduce((value, key) => value[key], object)
const setAt = (object: any, path: (string | number)[], value: unknown) => {
    getAt(object, path.slice(0, -1))[path[path.length - 1]] = value
    return object
}
/** Parse and return either the parsed value or the zod issues (code, dotted path, keys), never a raw throw. */
const metaOutcome = (meta: unknown) => {
    try {
        return { ok: RecordMeta.parse(meta) as any }
    } catch (error: any) {
        return {
            issues: Array.isArray(error?.issues)
                ? error.issues.map((issue: any) => [
                      issue.code,
                      issue.path.join("."),
                      issue.keys?.join(","),
                  ])
                : [`non-zod: ${error?.name}: ${error?.message}`],
        }
    }
}

test("M1b-C1 RecordMeta: version, strict at every strict object, and every enum value (valid and invalid)", () => {
    assert.deepEqual(
        metaOutcome(fresh()),
        { ok: FULL },
        "control: the full otherwise-valid meta parses unchanged",
    )
    for (const v of [1, 0, "2"])
        assert.deepEqual(
            metaOutcome({ ...fresh(), v }),
            { issues: [["invalid_value", "v", undefined]] },
            `version ${String(v)} otherwise valid`,
        )
    const strictObjects: [string, (string | number)[]][] = [
        ["top level", []],
        ["authored", ["authored"]],
        ["range", ["range"]],
        ["preserve item", ["preserve", 0]],
        ["effects item", ["effects", 0]],
        ["region", ["region"]],
    ]
    for (const [name, path] of strictObjects) {
        const mutated = fresh()
        ;(path.length ? getAt(mutated, path) : mutated).extra = 1
        assert.deepEqual(
            metaOutcome(mutated),
            { issues: [["unrecognized_keys", path.join("."), "extra"]] },
            `unknown key at strict object: ${name}`,
        )
    }
    const enums: [string, (string | number)[], string[], string][] = [
        [
            "kind",
            ["kind"],
            [
                "exact-compress",
                "legacy-compress",
                "block-removal",
                "tool",
                "region",
                "applied-call",
                "withholding",
                "floor",
            ],
            "mystery",
        ],
        ["preserve.reason", ["preserve", 0, "reason"], ["authored-preserve"], "other"],
        [
            "effects.disposition",
            ["effects", 0, "disposition"],
            ["surviving-revision", "subsumed-by-parent-removal"],
            "other",
        ],
        [
            "effects.parentBases",
            ["effects", 0, "parentBases", 0],
            [
                "authored-retained",
                "configured-protection",
                "file-hold",
                "step-hold",
                "protected-user",
                "callback-hold",
            ],
            "other",
        ],
        ["source", ["source"], ["prune", "extract-distill", "compress-induced", "sweep"], "other"],
        [
            "form",
            ["form"],
            ["prune", "extract-distill", "legacy-question", "legacy-edit", "legacy-write"],
            "other",
        ],
        ["region.tag", ["region", "tag"], ["task_result", "task_error"], "task_other"],
        ["origin", ["origin"], ["shell-result"], "other"],
        ["basis", ["basis"], ["token", "character"], "other"],
    ]
    for (const [name, path, valid, invalid] of enums) {
        for (const value of valid) {
            const meta = setAt(fresh(), path, value)
            assert.deepEqual(metaOutcome(meta), { ok: meta }, `${name} accepts ${value}`)
        }
        assert.deepEqual(
            metaOutcome(setAt(fresh(), path, invalid)),
            { issues: [["invalid_value", path.join("."), undefined]] },
            `${name} refuses ${invalid}`,
        )
    }
})

test("M1b-C2 RecordMeta bounds: seq fields are non-negative safe integers and ids are non-empty strings", () => {
    const issuePaths = (meta: unknown) => {
        const outcome: any = metaOutcome(meta)
        // zod may report one value through several checks (int and max both fire above 2^53): compare the refused paths
        return outcome.ok ? "accepted" : [...new Set(outcome.issues.map((issue: any) => issue[1]))]
    }
    const seqPaths: (string | number)[][] = [
        ["blockId"],
        ["authored", "seq"],
        ["edgeOrder"],
        ["range", "startSeq"],
        ["range", "endSeq"],
        ["preserve", 0, "parentSeq"],
        ["effects", 0, "parentSeq"],
        ["region", "seq"],
        ["bodyStart"],
        ["bodyEnd"],
        ["withheldTokens"],
    ]
    for (const path of seqPaths) {
        for (const value of [0, Number.MAX_SAFE_INTEGER]) {
            const meta = setAt(fresh(), path, value)
            assert.deepEqual(metaOutcome(meta), { ok: meta }, `${path.join(".")} accepts ${value}`)
        }
        for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"])
            assert.deepEqual(
                issuePaths(setAt(fresh(), path, value)),
                [path.join(".")],
                `${path.join(".")} refuses ${String(value)}`,
            )
    }
    const idPaths: (string | number)[][] = [
        ["authored", "callId"],
        ["executor"],
        ["preserve", 0, "callId"],
        ["effects", 0, "callId"],
    ]
    for (const path of idPaths) {
        const meta = setAt(fresh(), path, "x")
        assert.deepEqual(
            metaOutcome(meta),
            { ok: meta },
            `${path.join(".")} accepts a non-empty id`,
        )
        for (const value of ["", 1])
            assert.deepEqual(
                issuePaths(setAt(fresh(), path, value)),
                [path.join(".")],
                `${path.join(".")} refuses ${JSON.stringify(value)}`,
            )
    }
})

test("R-78 carrier meta requires canonical direct row-seq intervals, including explicit empty D", () => {
    for (const direct of [
        [],
        [[0, 0]],
        [
            [0, 2],
            [4, 7],
        ],
        [[Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]],
    ])
        assert.deepEqual(CarrierMeta.parse({ ...fresh(), direct }).direct, direct)
    for (const direct of [
        undefined,
        [[2, 1]],
        [
            [0, 2],
            [2, 4],
        ],
        [
            [0, 2],
            [3, 4],
        ],
        [
            [4, 5],
            [0, 2],
        ],
        [[-1, 2]],
        [[0.5, 2]],
        [[0, Number.MAX_SAFE_INTEGER + 1]],
        [[0]],
        [[0, 2, 3]],
    ])
        assert.equal(
            CarrierMeta.safeParse({ ...fresh(), direct }).success,
            false,
            JSON.stringify(direct),
        )
    const missing = fresh()
    delete missing.direct
    assert.equal(CarrierMeta.safeParse(missing).success, false)
    assert.equal(RecordMeta.safeParse({ v: 2, kind: "floor" }).success, true)
})

/* ================================================================== E. policyRecords (ICM metadata only) */

/**
 * ICM METADATA TESTS. They exercise only policyRecords' local selection rule on hand-built CoreView metadata, with no
 * Core calls. They are NOT verified Core v20 parity and fake no alias/renderer for non-carrier supersede.
 */
const rv = (r: Record<string, unknown>): any => ({
    targets: [],
    createdSeq: 0,
    supersedes: [],
    masked: false,
    ...r,
})
const metaView = (boundary: number, records: any[]): any => ({
    revision: 1,
    population: { boundary, skipped: [] },
    rows: [],
    records,
    commits: [],
    template: null,
})
const selected = (boundary: number, records: any[]) =>
    run(() =>
        policyRecords(metaView(boundary, records), runtime)
            .map((entry: any) => entry.id)
            .sort(),
    )
const carrier = (idv: string, anchorSeq: number | undefined, over: Record<string, unknown> = {}) =>
    rv({ id: idv, kind: "carrier", anchorSeq, record: { kind: "carrier" }, ...over })
const linked = (
    idv: string,
    kind: string,
    unit: string,
    anchorSeq: number | undefined,
    over: Record<string, unknown> = {},
) => rv({ id: idv, kind, unit, anchorSeq, record: { kind }, ...over })
const hide = (idv: string, target: string) =>
    rv({ id: idv, kind: "hideCarrier", record: { kind: "hideCarrier", carrier: target } })

test("M1b-E1 equal boundary: a carrier anchored exactly at the boundary applies, one row earlier does not (ICM metadata)", () => {
    const unit = (anchor: number) => [carrier("c1", anchor), linked("o1", "omit", "c1", anchor)]
    assert.deepEqual(selected(10, unit(10)), { value: ["c1", "o1"] }, "anchor == boundary")
    assert.deepEqual(selected(10, unit(9)), { value: [] }, "anchor == boundary - 1")
    assert.deepEqual(selected(11, unit(10)), { value: [] }, "boundary moves past the anchor")
    // fail-closed: a view without Core's population is refused, never read as "everything applies"
    const noPopulation = run(() =>
        policyRecords({ ...metaView(10, []), population: undefined } as any, runtime),
    )
    assert.ok(
        "threw" in noPopulation && /requires Core's population/.test(noPopulation.threw),
        `a missing population is refused by name: ${JSON.stringify(noPopulation)}`,
    )
    assert.deepEqual(
        run(() => policyRecords(metaView(10, []), runtime)),
        { value: [] },
        "control: the same empty view with a population returns no records",
    )
})

test("M1b-E5b unit with no head falls back to its own anchor; out-of-population and anchorless members are excluded (ICM metadata)", () => {
    const members = [
        linked("in", "replace", "ghost", 12),
        linked("out", "replace", "ghost", 9),
        linked("noAnchor", "replace", "ghost", undefined),
        linked("retiredIn", "replace", "ghost", 12, { retired: { reason: "owner", rev: 1 } }),
        rv({ id: "free", kind: "replace", anchorSeq: 1, record: { kind: "replace" } }),
    ]
    assert.deepEqual(selected(10, members), { value: ["free", "in"] }, "carrier absent")
    assert.deepEqual(
        selected(10, [carrier("ghost", 12, { retired: { reason: "owner", rev: 1 } }), ...members]),
        { value: ["free", "in"] },
        "retired carrier is not a head either",
    )
    assert.deepEqual(
        selected(10, [
            carrier("p", 12, { masked: true }),
            linked("pp", "replace", "p", 12),
            rv({ id: "masker", kind: "replace", supersedes: ["p"], record: { kind: "replace" } }),
        ]),
        { value: ["masker", "pp"] },
        "a noncarrier mask leaves the member's anchor fallback, not a false carrier history candidate",
    )
})

test("M1b-E6 hide outside: a hideCarrier applies only with its applicable carrier (ICM metadata)", () => {
    assert.deepEqual(
        selected(10, [
            carrier("cIn", 12),
            hide("hIn", "cIn"),
            carrier("cOut", 3),
            hide("hOut", "cOut"),
            hide("hNone", "nonexistent"),
        ]),
        { value: ["cIn", "hIn"] },
    )
})

test("M1b-E7 masked body history: reached through supersedes from an unmasked candidate only (ICM metadata, no renderer)", () => {
    const history = [
        rv({ id: "r1", kind: "replace", masked: true, record: { kind: "replace" } }),
        rv({
            id: "r2",
            kind: "replace",
            masked: true,
            supersedes: ["r1"],
            record: { kind: "replace" },
        }),
        rv({ id: "r3", kind: "replace", supersedes: ["r2"], record: { kind: "replace" } }),
    ]
    assert.deepEqual(
        selected(10, history),
        { value: ["r1", "r2", "r3"] },
        "transitive history is retained",
    )
    // the result keeps the view's own order (the history graph applies records in view order), not selection order
    assert.deepEqual(
        run(() =>
            policyRecords(metaView(10, [history[0], history[2], history[1]]), runtime).map(
                (entry: any) => entry.id,
            ),
        ),
        { value: ["r1", "r3", "r2"] },
        "view order, not selection order",
    )
    // confusable negative through the same callable: the only superseder lies outside the population
    assert.deepEqual(
        selected(10, [
            carrier("cOut", 3),
            rv({ id: "r0", kind: "replace", masked: true, record: { kind: "replace" } }),
            linked("s", "replace", "cOut", 3, { supersedes: ["r0"] }),
        ]),
        { value: [] },
        "masked history without an applicable unmasked head is not selected",
    )
    // the supersede closure is limited to candidates: a record of an out-of-population unit is never pulled in
    assert.deepEqual(
        selected(10, [
            carrier("cOut", 3),
            linked("y", "replace", "cOut", 3),
            rv({ id: "x", kind: "replace", supersedes: ["y"], record: { kind: "replace" } }),
        ]),
        { value: ["x"] },
        "an applicable record cannot leak an out-of-population unit through supersedes",
    )
})

test("M1b-E2/E3/E4/E5a Core SDK lineage rule (ICM metadata projection fixtures)", () => {
    // P is consumed by U: P's carrier/omit are masked, P's induced replace is not; U's records supersede P's.
    const consumed = (uAnchor: number) => [
        carrier("cP", 20, { masked: true }),
        linked("oP", "omit", "cP", 20, { masked: true }),
        linked("iP", "replace", "cP", 20),
        carrier("cU", uAnchor, { supersedes: ["cP"] }),
        linked("oU", "omit", "cU", uAnchor, { supersedes: ["oP"] }),
    ]
    assert.deepEqual(
        selected(10, consumed(15)),
        { value: ["cP", "cU", "iP", "oP", "oU"] },
        "applicable head U selects P's whole lineage",
    )
    assert.deepEqual(
        selected(10, consumed(5)),
        { value: [] },
        "U out of population: P's surviving effect does not fall back to its own anchor",
    )
})
