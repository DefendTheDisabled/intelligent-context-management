// Author: Partner-GPT 2026-10-31T20:48-05:00
// Exact pinned v1 tagger and host predicates; not a whole-host/converter execution.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import ts from "typescript"
import { Schema } from "effect"

import { hostRepo, maintainerHostCommitSkip } from "./local-checkouts"
import { V1_ORACLE_PIN, configuredV1PhaseOracle, v1OracleSkip, v1PhaseOracle } from "./v1-phase-oracle"

/**
 * The pinned v1 oracle, from ICM_V1_PHASE_ORACLE (tests/v1-phase-oracle.ts); "" when unset. `load()` fails
 * first in that case, naming the variable and the pin, and otherwise proves with `git diff --exit-code` that
 * the configured checkout is untouched pinned code. Tests that use it carry `{ skip: v1OracleSkip() }`.
 */
export const V1_ICM = configuredV1PhaseOracle() ?? ""
export const V1_PIN = V1_ORACLE_PIN
/** The v1 host whose sources the oracle checks: maintainer-only (tests/host-pins.json). */
const HOST_PIN = "9d75c7495e"

/**
 * The `skip` option for a test that loads this oracle: it needs the v1 phase oracle AND the maintainer-only
 * host commit HOST_PIN in ICM_HOST_REPO. Each reason names what is missing; ICM_REQUIRE_V1_ORACLES=1 makes
 * both failures instead.
 */
export function m1fV1Skip(): string | false {
    return v1OracleSkip() || maintainerHostCommitSkip(HOST_PIN)
}
const source = (path: string, pin = HOST_PIN) =>
    execFileSync("git", ["show", `${pin}:${path}`], { cwd: hostRepo(), encoding: "utf8" })
const logger: any = { debug() {}, warn() {}, info() {}, error() {} }

function nodes(text: string, predicate: (node: ts.Node) => boolean) {
    const file = ts.createSourceFile("pinned.ts", text, ts.ScriptTarget.Latest, true)
    const found: ts.Node[] = []
    const visit = (node: ts.Node) => {
        if (predicate(node)) found.push(node)
        ts.forEachChild(node, visit)
    }
    visit(file)
    return { file, found }
}
const errorGates = (text: string) =>
    nodes(
        text,
        (node) =>
            ts.isIfStatement(node) &&
            node.expression.getText().includes("msg.info.error") &&
            node.expression.getText().includes("AbortedError.isInstance(msg.info.error)") &&
            node.expression.getText().includes("msg.parts.some"),
    )

let pending: ReturnType<typeof load> | undefined
export const v1N1Oracle = () => (pending ??= load())
async function load() {
    v1PhaseOracle() // Unset: fail naming the variable, before any path is used.
    execFileSync(
        "git",
        ["diff", "--exit-code", V1_PIN, "--", "lib", "package.json", "package-lock.json"],
        { cwd: V1_ICM, stdio: "pipe" },
    )
    const tagger = await import(pathToFileURL(`${V1_ICM}/lib/message-ids.ts`).href)
    const host = source("packages/opencode/src/session/message-v2.ts")
    const gates = errorGates(host)
    assert.equal(gates.found.length, 1, "one exact host error gate")
    assert.equal(
        errorGates(
            host.replace(
                "AbortedError.isInstance(msg.info.error)",
                "OtherError.isInstance(msg.info.error)",
            ),
        ).found.length,
        0,
        "a confusable other error classifier is not the abort gate",
    )
    const errorGate = gates.found[0] as ts.IfStatement
    const skips = nodes(
        host,
        (node) =>
            ts.isIfStatement(node) && node.expression.getText().includes("msg.parts.length === 0"),
    )
    assert.equal(skips.found.length, 1)
    const emptyGate = skips.found[0] as ts.IfStatement
    const utility = source("packages/core/src/util/error.ts")
    assert.equal(utility.split('from "effect"').length, 2)
    const js = ts.transpileModule(
        utility.replace('from "effect"', `from ${JSON.stringify(import.meta.resolve("effect"))}`),
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
    ).outputText
    const { NamedError } = await import(
        `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`
    )
    const declarations = nodes(
        source("packages/core/src/v1/session.ts"),
        (node) => ts.isVariableDeclaration(node) && node.name.getText() === "AbortedError",
    )
    assert.equal(declarations.found.length, 1)
    const declaration = declarations.found[0] as ts.VariableDeclaration
    const AbortedError = new Function(
        "NamedError",
        "Schema",
        `return ${declaration.initializer!.getText()}`,
    )(NamedError, Schema)
    const aborted = new AbortedError({ message: "fixture abort" }).toObject()
    assert.equal(aborted.name, "MessageAbortedError")
    assert.equal(AbortedError.isInstance(aborted), true)
    assert.equal(AbortedError.isInstance({ name: "APIError", data: {} }), false)
    const step = source("packages/core/src/session/runner/step.ts", "e5aae1555a")
    const interruptions = nodes(
        step,
        (node) => ts.isVariableDeclaration(node) && node.name.getText() === "STEP_INTERRUPTED",
    )
    assert.equal(interruptions.found.length, 1)
    const interruption = interruptions.found[0] as ts.VariableDeclaration
    const initializer = interruption.initializer as ts.AsExpression
    const coreAborted = new Function(`return (${initializer.expression.getText()})`)()
    assert.equal(coreAborted.type, "aborted", "Core's actual assistant-interruption producer")
    assert.equal(
        nodes(
            step,
            (node) =>
                ts.isCallExpression(node) &&
                node.expression.getText() === "publisher.failAssistant" &&
                node.arguments[0]?.getText() === "STEP_INTERRUPTED",
        ).found.length,
        1,
    )
    // Evaluate the actual pinned expressions, not a hand-written substitute for their rules.
    const errors = new Function(
        "msg",
        "AbortedError",
        `return !!(${errorGate.expression.getText()})`,
    )
    const empties = new Function(
        "msg",
        "restoredAssistant",
        `return !!(${emptyGate.expression.getText()})`,
    )
    return {
        aborted,
        evidence: {
            hostPin: HOST_PIN,
            errorGateLine: gates.file.getLineAndCharacterOfPosition(errorGate.getStart()).line + 1,
            emptyGateLine: skips.file.getLineAndCharacterOfPosition(emptyGate.getStart()).line + 1,
            abortedDeclarationLine:
                declarations.file.getLineAndCharacterOfPosition(declaration.getStart()).line + 1,
            coreAbortDeclarationLine:
                interruptions.file.getLineAndCharacterOfPosition(interruption.getStart()).line + 1,
        },
        observe(source: readonly any[], emit = true) {
            const messages = structuredClone(source)
            const state = { messageRefs: { byRawId: new Map(), byRef: new Map(), nextRef: 0 } }
            tagger.assignMessageRefs(state, messages)
            tagger.insertMessageIdContext(
                state,
                { tools: { compress: { permission: emit ? "allow" : "deny" } } },
                logger,
                messages,
            )
            return {
                state,
                messages,
                kept: messages.filter(
                    (msg: any) =>
                        msg.info.role !== "assistant" ||
                        (!empties(msg, false) && !errors(msg, AbortedError)),
                ),
            }
        },
    }
}

/** The actual private v1 renderer with its real helpers, exposed only to diagnostics. */
export async function v1RangeRenderer() {
    await v1N1Oracle() // Same tracked-source comparison and pinned host checks.
    const text = execFileSync("git", ["show", `${V1_PIN}:lib/messages/apply-management.ts`], {
        cwd: V1_ICM,
        encoding: "utf8",
    })
    const selected = nodes(
        text,
        (node) =>
            ts.isVariableDeclaration(node) && node.name.getText() === "filterCompressedRanges",
    )
    assert.equal(selected.found.length, 1)
    const expression = (selected.found[0] as ts.VariableDeclaration).initializer!.getText()
    const js = ts.transpileModule(`const chosen = ${expression}`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText
    const utils = await import(pathToFileURL(`${V1_ICM}/lib/messages/utils.ts`).href)
    const shared = await import(pathToFileURL(`${V1_ICM}/lib/shared-utils.ts`).href)
    return new Function(
        "generateStableId",
        "getCompressedBlockMetadataDonor",
        "createSyntheticUserMessage",
        `${js}; return chosen`,
    )(
        utils.generateStableId,
        shared.getCompressedBlockMetadataDonor,
        utils.createSyntheticUserMessage,
    )
}
