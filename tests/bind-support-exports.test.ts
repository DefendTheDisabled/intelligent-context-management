import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
} from "./ordinary-epoch-fixture.js"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import {
    COMMIT_BOUNDARY_UNRESOLVED,
    bindPreparedQueue,
    buildCompileAddressView,
    noteCommitDegraded,
    stagedTargetCallIds,
    toolCallBoundaryFromKey,
} from "../lib/state/bind.js"
import {
    compileQueue,
    prepareStagedQueue,
    resolveAuthoredKey,
    stageOperation,
} from "../lib/state/staged-queue.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import type {
    AuthoredMutationKey,
    StagedOperation,
    StagedOperationDraft,
    WithParts,
} from "../lib/state/types.js"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Direct exercise of `bind.ts`'s five support exports.
 *
 * These are on CP-038's commit path and were reachable only THROUGH `bindCommitCandidate`
 * and `recomposeStagedPlan` in the existing suites. Indirect execution is not the same
 * evidence: a caller that happens to pass one shape never discriminates the branch the
 * function exists for, and a defect in an unexercised branch survives a green run. Each
 * case below therefore pairs the property with the observation that would fail if the
 * branch were wrong — the union that must NOT sweep message IDs, the absent entry that
 * stops a preserve claiming an outside parent, the state channel that must survive a
 * missing logger, and the compile failure that must degrade rather than throw.
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const COUNT = (bytes: string): number => Math.ceil(bytes.length / 4)

function key(messageOrdinal: number, partIndex: number, suffix: string): AuthoredMutationKey {
    return {
        messageOrdinal,
        messageCreatedAt: 1_000 + messageOrdinal,
        messageId: `m${messageOrdinal}`,
        partIndex,
        partId: `prt_${suffix}`,
        callId: `call_${suffix}`,
    }
}

function toolPart(callID: string, id = `p_${callID}`) {
    return { type: "tool", id, tool: "read", callID, state: { status: "completed", output: "x" } }
}

function message(id: string, created: number, parts: any[], role = "assistant"): WithParts {
    return { info: { id, role, time: { created } }, parts } as unknown as WithParts
}

/** Four messages: m0 … m3, each carrying one tool call, in chronological order. */
function baseMessages(): WithParts[] {
    return [
        message("m0", 100, [toolPart("c0")]),
        message("m1", 200, [toolPart("c1")]),
        message("m2", 300, [toolPart("c2")]),
        message("m3", 400, [toolPart("c3")]),
    ]
}

function messagesWithAmbiguousPruneAuthor(): WithParts[] {
    return [
        ...baseMessages(),
        message("m4", 500, [
            {
                type: "tool",
                id: "p_prune_first",
                tool: "prune",
                callID: "call_prune_first",
                state: { status: "completed", output: "ok" },
            },
            {
                type: "tool",
                id: "p_prune_second",
                tool: "prune",
                callID: "call_prune_second",
                state: { status: "completed", output: "ok" },
            },
        ]),
    ]
}

const currency: any = {
    ordinaryCounterId: "provider-usage",
    legacyCounterId: "legacy-test",
    ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
    reading: { messageId: "m1", stepFinishPartId: "sf1", timeCreated: 200 },
    overflowCounterId: "overflow-o200k",
    provider: "openai",
    model: "gpt-5.5",
    tokenizer: "o200k",
}

const COMMIT: any = {
    kind: "tool-call",
    messageId: "m3",
    partId: "prt_exec",
    callId: "call_exec",
}

function tsFilesUnder(directory: string): string[] {
    const files: string[] = []
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) files.push(...tsFilesUnder(path))
        else if (entry.isFile() && path.endsWith(".ts")) files.push(path)
    }
    return files
}

const productionTsFiles = (): string[] => tsFilesUnder(join(ROOT, "lib"))
const testTsFiles = (): string[] => tsFilesUnder(join(ROOT, "tests"))

function functionName(node: ts.Node): string | null {
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
        if (ts.isFunctionDeclaration(current) && current.name) return current.name.text
    }
    return null
}

function callExpressionName(expression: ts.LeftHandSideExpression): string | null {
    if (ts.isIdentifier(expression)) return expression.text
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text
    return null
}

function callSitesInSource(source: string, file: string, callee: string) {
    const sites: Array<{ file: string; owner: string | null }> = []
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && callExpressionName(node.expression) === callee) {
            sites.push({ file, owner: functionName(node) })
        }
        ts.forEachChild(node, visit)
    }
    visit(sourceFile)
    return sites
}

function callSites(files: readonly string[], callee: string) {
    const sites: Array<{ file: string; owner: string | null }> = []
    for (const file of files) {
        sites.push(
            ...callSitesInSource(
                readFileSync(file, "utf8"),
                relative(ROOT, file).replaceAll("\\", "/"),
                callee,
            ),
        )
    }
    return sites
}

function statementCalls(statement: ts.Node, callee: string): boolean {
    let found = false
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && callExpressionName(node.expression) === callee) {
            found = true
        }
        if (!found) ts.forEachChild(node, visit)
    }
    visit(statement)
    return found
}

function isCompiledAssignment(statement: ts.Statement): boolean {
    if (!ts.isVariableStatement(statement)) return false
    return statement.declarationList.declarations.some(
        (declaration) =>
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === "compiled" &&
            declaration.initializer !== undefined &&
            ts.isCallExpression(declaration.initializer) &&
            ts.isIdentifier(declaration.initializer.expression) &&
            declaration.initializer.expression.text === "compileQueue",
    )
}

function isInvalidCompiledGuard(statement: ts.Statement): boolean {
    if (!ts.isIfStatement(statement)) return false
    const expression = statement.expression
    if (
        !ts.isPrefixUnaryExpression(expression) ||
        expression.operator !== ts.SyntaxKind.ExclamationToken ||
        !ts.isPropertyAccessExpression(expression.operand) ||
        !ts.isIdentifier(expression.operand.expression) ||
        expression.operand.expression.text !== "compiled" ||
        expression.operand.name.text !== "valid"
    ) {
        return false
    }
    const body = ts.isBlock(statement.thenStatement)
        ? statement.thenStatement.statements
        : [statement.thenStatement]
    const last = body.at(-1)
    return (
        last !== undefined &&
        ts.isReturnStatement(last) &&
        last.expression?.kind === ts.SyntaxKind.NullKeyword
    )
}

function invalidCompileReturnDominatesBind(source: string): boolean {
    const sourceFile = ts.createSourceFile("bind.ts", source, ts.ScriptTarget.Latest, true)
    let target: ts.FunctionDeclaration | undefined
    const visit = (node: ts.Node): void => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === "bindPreparedQueue") target = node
        ts.forEachChild(node, visit)
    }
    visit(sourceFile)
    if (!target?.body) return false

    const statements = [...target.body.statements]
    const compileIndex = statements.findIndex(isCompiledAssignment)
    const guardIndex = statements.findIndex(isInvalidCompiledGuard)
    const bindIndex = statements.findIndex((statement) => statementCalls(statement, "bindCommitCandidate"))
    return compileIndex >= 0 && compileIndex < guardIndex && guardIndex < bindIndex
}

const retiredAuthoredKeySymbols = [
    ["require", "Authored", "Key"].join(""),
    ["Missing", "Authored", "Key", "Error"].join(""),
]

function retiredSymbolHits(source: string): string[] {
    return retiredAuthoredKeySymbols.filter((symbol) => source.includes(symbol))
}

function completeTextLines(source: string): string[] {
    return source
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
}

const retiredUniversalPatterns = [
    /\bauthoredKey\b.{0,140}\brequired\s+at\s+bind\b/i,
    /\b(?:every|any)\b.{0,120}\b(?:staged\s+)?(?:op(?:eration)?|intent|tool|member)s?\b.{0,140}\bauthored\s+key\b/i,
    /\bcompileQueue\b.{0,100}\binvalid\b.{0,120}\b(?:any|every)\b/i,
    /\b(?:a|any|every)\s+keyless\s+(?:op(?:eration)?|intent|member)\b.{0,140}\b(?:compileQueue|compile|commit)\b.{0,100}\b(?:invalid|degrades?|fails?|cannot)\b/i,
    /\b(?:must|does)\s+gate\s+every\s+tool\b/i,
    /\bcompileQueue\b.{0,100}\bgates?\s+every\b/i,
    /\boptional\s+here\b.{0,120}\brequired\s+at\b/i,
    /\brequired\s+at\s+bind\b/i,
    /\b(?:a|any|every)\s+keyless\s+(?:op(?:eration)?|intent|member)\s+makes\b/i,
    /\bauthored\s+key\b.{0,100}\bfails?\s+closed\b.{0,100}\bevery\s+tool\b/i,
    /\babsence\s+fails\s+the\s+commit\s+closed\b/i,
    /\b(?:such|an?|the)\s+(?:keyless\s+)?intent\b.{0,140}\bcannot\s+reach\s+a\s+commit\b/i,
]

function retiredUniversalLines(source: string): string[] {
    return completeTextLines(source).filter((line) =>
        retiredUniversalPatterns.some((pattern) => pattern.test(line)),
    )
}

function unscopedAuthoredKeyUniversals(source: string): string[] {
    return retiredUniversalLines(source).filter(
        (line) => !/\bcounted\b|\brecord-producing\b/i.test(line),
    )
}

const retiredInvocationRationales = [
    {
        name: "own-call inability",
        pattern: new RegExp(
            `\\b(?:plugin\\s+)?${["to", "ol"].join("")}\\b.{0,100}\\b(?:${["can", "not"].join("")}|can\\s+not|can't|(?:is\\s+)?unable\\s+to)\\s+name\\b.{0,100}\\b(?:its\\s+)?own\\s+call\\b`,
            "i",
        ),
    },
    {
        name: "runtime-field absence",
        pattern: new RegExp(
            `\\b${["Tool", "Context"].join("")}\\b.{0,120}\\b(?:carries|contains|has)\\s+(?:no|NO)\\s+(?:\\x60)?${["call", "ID"].join("")}\\b(?:\\x60)?`,
            "i",
        ),
    },
    {
        name: "mandatory indirection",
        pattern: new RegExp(
            `\\b${["in", "direction"].join("")}\\s+(?:is|was)\\s+${["for", "ced"].join("")}\\b`,
            "i",
        ),
    },
] as const

function retiredInvocationRationaleHits(source: string): string[] {
    const prose = completeTextLines(source).join(" ")
    return retiredInvocationRationales
        .filter(({ pattern }) => pattern.test(prose))
        .map(({ name }) => name)
}

/**
 * A compress draft that compiles. Mirrors `bind-commit.test.ts`'s fixture so the valid case
 * here is one the commit suite already proves compilable — the variable under test is
 * `bindPreparedQueue`'s own wiring, not draft validity.
 */
function compressDraft(over: Record<string, unknown> = {}): StagedOperationDraft {
    return {
        tool: "compress",
        plannedDelta: 900,
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        origins: new Map(),
        authoredKey: key(3, 0, "cmp"),
        anchorMessageId: "m2",
        expandedSummary: "SUMMARY BODY",
        consumedBlockIds: [],
        manageableToolIds: [],
        manageableMessageIds: ["m0", "m1"],
        preserveCallIds: [],
        newSummaryTokens: 50,
        liveRemoved: 950,
        ...over,
    } as unknown as StagedOperationDraft
}

// ---------------------------------------------------------------------------

describe("CP-ctx-052 BIR-3 — authored-key gate reachability and cleanup", () => {
    it("calibrates the sole-caller scan and the invalid-compile dominance checker", () => {
        const positive = `
            function bindPreparedQueue() {
                const compiled = compileQueue()
                if (!compiled.valid) { note(); return null }
                return bindCommitCandidate()
            }
        `
        const confusable = `
            function bindPreparedQueue() {
                const compiled = compileQueue()
                const candidate = bindCommitCandidate()
                if (!compiled.valid) return null
                return candidate
            }
        `
        const nonCalls = `
            const directReference = bindCommitCandidate
            const propertyReference = object.bindCommitCandidate
        `

        assert.deepEqual(callSitesInSource(positive, "positive.ts", "bindCommitCandidate"), [
            { file: "positive.ts", owner: "bindPreparedQueue" },
        ])
        assert.deepEqual(callSitesInSource(confusable, "confusable.ts", "bindCommitCandidate"), [
            { file: "confusable.ts", owner: "bindPreparedQueue" },
        ])
        assert.deepEqual(
            callSitesInSource(nonCalls, "non-calls.ts", "bindCommitCandidate"),
            [],
            "identifier and property reads are not calls",
        )
        assert.equal(invalidCompileReturnDominatesBind(positive), true)
        assert.equal(
            invalidCompileReturnDominatesBind(confusable),
            false,
            "the same symbols in the wrong order do not establish dominance",
        )
    })

    it("pins the one production caller behind the dominating invalid-compile return", () => {
        const bindPath = join(ROOT, "lib/state/bind.ts")
        const bindSource = readFileSync(bindPath, "utf8")

        assert.deepEqual(callSites(productionTsFiles(), "bindCommitCandidate"), [
            { file: "lib/state/bind.ts", owner: "bindPreparedQueue" },
        ])
        assert.equal(
            invalidCompileReturnDominatesBind(bindSource),
            true,
            "bindPreparedQueue must return on !compiled.valid before its sole commit-candidate call",
        )
    })

    it("removes the retired symbols while retaining the compiler gate and visible-case tests", () => {
        const positive = `const ${retiredAuthoredKeySymbols[0]} = 1; class ${retiredAuthoredKeySymbols[1]} {}`
        assert.deepEqual(retiredSymbolHits(positive), retiredAuthoredKeySymbols)
        assert.deepEqual(retiredSymbolHits("const resolveAuthoredKey = 1"), [])

        const hits = [...productionTsFiles(), ...testTsFiles()].flatMap((file) =>
            retiredSymbolHits(readFileSync(file, "utf8")).map((symbol) => ({
                file: relative(ROOT, file).replaceAll("\\", "/"),
                symbol,
            })),
        )
        assert.deepEqual(hits, [], "the dead helper/class must have zero source or test occurrences")

        const missingKeyCode = ["missing", "authored", "key"].join("-")
        const stagedQueueSource = readFileSync(join(ROOT, "lib/state/staged-queue.ts"), "utf8")
        const productionGatePattern = new RegExp(`code:\\s*["']${missingKeyCode}["']`, "g")
        assert.equal(
            stagedQueueSource.match(productionGatePattern)?.length ?? 0,
            1,
            "the counted/record-producing compiler gate remains single-homed",
        )

        const compileTests = readFileSync(join(ROOT, "tests/compile-queue.test.ts"), "utf8")
        assert.ok(
            (compileTests.match(new RegExp(missingKeyCode, "g"))?.length ?? 0) >= 3,
            "visible compress, prune, and mixed controls still assert the production error code",
        )
    })

    it("rejects unscoped authored-key universals and accepts their scoped counterparts", () => {
        // Construct the bad forms so this file's own whole-text application does not exempt
        // itself or poison its result. At runtime these are the exact retired sentences.
        const everyWord = ["eve", "ry"].join("")
        const anyWord = ["an", "y"].join("")
        const compilerName = ["compile", "Queue"].join("")
        const keylessOperation = ["keyless", "op"].join(" ")
        const authoredProperty = ["authored", "Key"].join("")
        const authoredWords = ["authored", "key"].join(" ")
        const bindPhase = ["bi", "nd"].join("")
        const optionalWord = ["opti", "onal"].join("")
        const requiredWord = ["requ", "ired"].join("")
        const unscopedControls = [
            `${everyWord} staged op carries its authored key before bind.`,
            `A ${keylessOperation} makes ${compilerName} invalid.`,
            `${compilerName} is INVALID when ${anyWord} staged op lacks one.`,
            `The implementation must gate ${everyWord} tool.`,
            `${authoredProperty} is optional at intent and required at ${bindPhase}.`,
            `${authoredProperty} is ${optionalWord} here,\n${requiredWord} at ${bindPhase}.`,
            `A ${keylessOperation} makes ${compilerName}\ninvalid.`,
            `${authoredWords} fails closed for ${everyWord} tool.`,
        ]
        const scopedControls = [
            "Every staged op that is counted/record-producing carries its authored key before bind.",
            "A keyless op makes compileQueue invalid only when counted/record-producing.",
            "compileQueue is INVALID when any counted/record-producing staged op lacks one.",
            "The implementation must gate every tool when counted/record-producing.",
            "authoredKey is required at bind only for counted/record-producing operations.",
            "authoredKey is optional here,\nrequired at bind only for counted/record-producing operations.",
            "A keyless op makes a counted/record-producing compileQueue record\ninvalid.",
            "Authored key fails closed for every tool when counted/record-producing.",
        ]

        for (const control of unscopedControls) {
            assert.ok(
                unscopedAuthoredKeyUniversals(control).length > 0,
                `the matcher rejects the unscoped control: ${control}`,
            )
        }
        for (const control of scopedControls) {
            assert.ok(
                retiredUniversalLines(control).length > 0,
                `the matcher recognizes the retired form before applying scope: ${control}`,
            )
            assert.deepEqual(
                unscopedAuthoredKeyUniversals(control),
                [],
                `the matcher accepts the scoped control: ${control}`,
            )
        }

        const guardedFiles = [...productionTsFiles(), ...testTsFiles()].map((file) => ({
            file: relative(ROOT, file).replaceAll("\\", "/"),
            source: readFileSync(file, "utf8"),
        }))
        const sourceCalibration = guardedFiles.find(
            ({ file }) => file === "lib/state/staged-queue.ts",
        )
        const testCalibration = guardedFiles.find(
            ({ file }) => file === "tests/compile-queue.test.ts",
        )
        assert.ok(
            completeTextLines(sourceCalibration?.source ?? "").some((line) =>
                line.includes("must gate EVERY counted/record-producing tool kind"),
            ),
            "the whole-file source guard reads a known scoped production sentence",
        )
        assert.ok(
            completeTextLines(testCalibration?.source ?? "").some((line) =>
                line.includes("§2.14 authored key gates counted/record-producing operations"),
            ),
            "the whole-file test guard reads a known scoped test-description string",
        )

        const hits = guardedFiles.flatMap(({ file, source }) =>
            unscopedAuthoredKeyUniversals(source).map((line) => ({ file, line })),
        )
        assert.deepEqual(hits, [], "no source/test line may retain the false universal")
    })

    it("rejects the retired invocation-attribution rationale across source and tests", () => {
        // Construct the retired forms so this guard can inspect its own file without matching
        // the controls as source prose. The split-line control proves comment wrapping cannot
        // hide the rationale from the whole-file normalization.
        const toolWord = ["to", "ol"].join("")
        const cannotWord = ["can", "not"].join("")
        const toolContextWord = ["Tool", "Context"].join("")
        const callIdWord = ["call", "ID"].join("")
        const carriesNo = ["carries", "no"].join(" ")
        const indirectionWord = ["in", "direction"].join("")
        const forcedWord = ["for", "ced"].join("")
        const retiredControls = [
            `A plugin ${toolWord} ${cannotWord} name its own call directly.`,
            `A plugin ${toolContextWord} ${carriesNo} ${callIdWord}.`,
            `That ${indirectionWord} is ${forcedWord}, not chosen.`,
            `A plugin ${toolWord} ${cannotWord} name\nits own call directly.`,
        ]
        const permittedControls = [
            "A plugin tool can name its own call from the runtime context.",
            "The declared plugin ToolContext type does not declare callID; the host populates it at runtime.",
            "The name-only indirection is not forced; it is a fallback.",
        ]

        for (const control of retiredControls) {
            assert.ok(
                retiredInvocationRationaleHits(control).length > 0,
                `the matcher rejects the retired control: ${control}`,
            )
        }
        for (const control of permittedControls) {
            assert.deepEqual(
                retiredInvocationRationaleHits(control),
                [],
                `the matcher accepts the precise control: ${control}`,
            )
        }

        const guardedFiles = [...productionTsFiles(), ...testTsFiles()].map((file) => ({
            file: relative(ROOT, file).replaceAll("\\", "/"),
            source: readFileSync(file, "utf8"),
        }))
        const stagedQueue = guardedFiles.find(({ file }) => file === "lib/state/staged-queue.ts")
        assert.ok(
            completeTextLines(stagedQueue?.source ?? "").some((line) =>
                line.includes(
                    "The published `ToolContext` type does not declare `callID`, while OpenCode's current",
                ),
            ),
            "the guard reads C5's governing replacement from staged-queue.ts",
        )

        const selectionSeeds = new Map([
            ["lib/state/staged-queue.ts", retiredControls[0]],
            ["tests/authored-key.test.ts", retiredControls[1]],
        ])
        const seededHits = guardedFiles.flatMap(({ file, source }) => {
            const seed = selectionSeeds.get(file)
            return seed && retiredInvocationRationaleHits(`${source}\n${seed}`).length > 0
                ? [file]
                : []
        })
        assert.deepEqual(
            seededHits,
            [...selectionSeeds.keys()],
            "the production-and-test harvest reaches both seeded guarded files",
        )

        const hits = guardedFiles.flatMap(({ file, source }) =>
            retiredInvocationRationaleHits(source).map((rationale) => ({ file, rationale })),
        )
        assert.deepEqual(hits, [], "no source/test prose may retain the retired rationale")
    })
})

describe("stagedTargetCallIds", () => {
    it("unions call IDs across all three op shapes and dedupes", () => {
        const ops = [
            { seq: 1, tool: "prune", plannedDelta: 10, origins: new Map(), callIDs: ["c0", "c1"] },
            {
                seq: 2,
                tool: "extract-distill",
                plannedDelta: 10,
                origins: new Map(),
                callID: "c2",
                replacementText: "r",
                originalTokens: 10,
                replacementTokens: 4,
            },
            {
                seq: 3,
                tool: "compress",
                plannedDelta: 10,
                origins: new Map(),
                anchorMessageId: "m2",
                expandedSummary: "s",
                consumedBlockIds: [],
                manageableToolIds: ["c3"],
                manageableMessageIds: ["m0", "m1"],
                // c0 is already contributed by the prune op above.
                preserveCallIds: ["c0"],
                newSummaryTokens: 5,
                liveRemoved: 1,
            },
        ] as unknown as StagedOperation[]

        const ids = stagedTargetCallIds(ops)
        assert.deepEqual([...ids].sort(), ["c0", "c1", "c2", "c3"], "union across all three shapes")
        assert.equal(ids.length, 4, "a call ID contributed by two ops appears once")
    })

    it("does not sweep a compress op's message IDs into the call-ID union", () => {
        // The discriminating control. `manageableMessageIds` sits beside `manageableToolIds`
        // on the same op; a projection that reached for the wrong field, or for both, would
        // still return a plausible non-empty array and still pass the test above. The address
        // view is built from this output, so a message ID arriving here would be resolved as
        // a call ID and land as a spurious `absent` entry.
        const ops = [
            {
                seq: 1,
                tool: "compress",
                plannedDelta: 10,
                origins: new Map(),
                anchorMessageId: "m2",
                expandedSummary: "s",
                consumedBlockIds: [],
                manageableToolIds: [],
                manageableMessageIds: ["m0", "m1"],
                preserveCallIds: [],
                newSummaryTokens: 5,
                liveRemoved: 1,
            },
        ] as unknown as StagedOperation[]

        assert.deepEqual(stagedTargetCallIds(ops), [], "message IDs are not call IDs")
    })
})

describe("toolCallBoundaryFromKey", () => {
    it("projects the authored key's own identity, field for field", () => {
        // deepEqual rather than field spot-checks: it also pins that the boundary carries
        // ONLY identity. `messageOrdinal`/`partIndex` are position, and CB-3's boundary is
        // matched against raw by identity — leaking position in would make the boundary
        // compare unequal after any reordering that left the part itself intact.
        assert.deepEqual(toolCallBoundaryFromKey(key(3, 2, "exec")), {
            kind: "tool-call",
            messageId: "m3",
            partId: "prt_exec",
            callId: "call_exec",
        })
    })

    it("keeps two keys that differ only by part distinct", () => {
        const a = toolCallBoundaryFromKey(key(3, 0, "one"))
        const b = toolCallBoundaryFromKey(key(3, 0, "two"))
        assert.notDeepEqual(a, b, "the boundary must not collapse distinct authoring parts")
    })
})

describe("noteCommitDegraded", () => {
    it("fires both channels from one call", () => {
        const warnings: Array<{ message: string; payload: any }> = []
        const logger: any = {
            info() {},
            debug() {},
            error() {},
            warn(message: string, payload: any) {
                warnings.push({ message, payload })
            },
        }
        const state = createSessionState()
        assert.equal(state.pendingDegradeWarnings, 0, "fixture precondition")

        noteCommitDegraded(state, logger, {
            path: "execute-management",
            reason: "boundary could not be resolved",
        })

        assert.equal(state.pendingDegradeWarnings, 1, "state channel")
        assert.equal(warnings.length, 1, "log channel")
        assert.equal(warnings[0].message, COMMIT_BOUNDARY_UNRESOLVED, "single-homed signature")
        assert.equal(warnings[0].payload.disposition, "applied-without-records")
        assert.equal(warnings[0].payload.path, "execute-management")
        assert.equal(warnings[0].payload.reason, "boundary could not be resolved")
    })

    it("increments the state channel even with no logger", () => {
        // The control for "a site cannot take half of the observability by accident": the
        // operator-facing count must not depend on a logger being supplied.
        const state = createSessionState()
        noteCommitDegraded(state, undefined, {
            path: "overflow-preflight",
            reason: "no logger present",
        })
        assert.equal(state.pendingDegradeWarnings, 1)
    })

    it("counts per event, leaving the collapse to the step drain", () => {
        const state = createSessionState()
        noteCommitDegraded(state, noopLogger, { path: "execute-management", reason: "one" })
        noteCommitDegraded(state, noopLogger, { path: "overflow-preflight", reason: "two" })
        assert.equal(state.pendingDegradeWarnings, 2, "two events, two increments")
    })
})

describe("buildCompileAddressView", () => {
    it("addresses a resolvable target and marks an unknown call ID absent", () => {
        const raw = buildRawMessageIndex(baseMessages())
        const view = buildCompileAddressView(raw, ["c1", "not-a-real-call"])

        const resolved: any = view.get("c1")
        assert.equal(resolved.kind, "raw-terminal")
        assert.equal(resolved.address.callID, "c1")
        assert.equal(resolved.address.parentMessageId, "m1", "the real parent, from raw")
        assert.equal(resolved.address.partId, "p_c1")

        // The absent branch is the one the compiler's `parentOf` reads as "no parent", and it
        // is what stops a preserve entry claiming a parent outside the selected set. A view
        // that omitted the key entirely, or invented an address, would break that guarantee
        // while still satisfying the resolvable case above.
        const absent: any = view.get("not-a-real-call")
        assert.equal(absent.kind, "absent")
        assert.equal(absent.callID, "not-a-real-call")
        assert.ok(absent.reason, "absence carries its reason")
    })

    it("dedupes a repeated call ID", () => {
        const raw = buildRawMessageIndex(baseMessages())
        const view = buildCompileAddressView(raw, ["c1", "c1", "c2"])
        assert.equal(view.size, 2)
    })
})

describe("bindPreparedQueue", () => {
    function prepared(state: any, messages: WithParts[]) {
        return prepareStagedQueue(state, messages, noopLogger)
    }

    it("returns null for an empty queue without raising a degrade", () => {
        const state = createSessionState()
        const messages = baseMessages()
        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: prepared(state, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })

        assert.equal(bound, null)
        assert.equal(
            state.pendingDegradeWarnings,
            0,
            "an empty queue is not a degraded commit — nothing was lost",
        )
    })

    it("binds a valid queue and raises no degrade", () => {
        const state = createSessionState()
        const messages = baseMessages()
        stageOperation(state, compressDraft())

        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: prepared(state, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })

        assert.notEqual(bound, null, "a compilable queue binds")
        assert.equal(state.pendingDegradeWarnings, 0, "no false degrade on the success path")
    })

    it("degrades through the single-homed signature when the queue does not compile (F-7)", () => {
        // This compress is counted/record-producing, so its optional intent key is required
        // before the compiler can draft its record. Staging it without one takes the SECOND
        // degrade entrance; that path formerly logged a hand-written string, so an audit keyed
        // to the constant missed it.
        const warnings: Array<{ message: string; payload: any }> = []
        const logger: any = {
            info() {},
            debug() {},
            error() {},
            warn(message: string, payload: any) {
                warnings.push({ message, payload })
            },
        }
        const state = createSessionState()
        const messages = baseMessages()
        stageOperation(state, compressDraft({ authoredKey: undefined }))

        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: prepared(state, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "overflow-preflight",
            logger,
        })

        assert.equal(bound, null, "an uncompilable queue does not bind")
        assert.equal(state.pendingDegradeWarnings, 1, "the degrade is counted, not thrown")
        const degrade = warnings.find((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED)
        assert.ok(degrade, "reports through the single-homed constant")
        assert.equal(degrade!.payload.path, "overflow-preflight", "the binding path travels")
        assert.match(degrade!.payload.reason, /did not compile/)
    })

    it("binds an ambiguously authored keyless prune when a keyed compress fully subsumes it", () => {
        const state = createSessionState()
        const messages = messagesWithAmbiguousPruneAuthor()
        const ambiguousKey = resolveAuthoredKey(messages, "m4", "prune")
        assert.equal(ambiguousKey, null, "two same-tool parts fail real authored-key resolution closed")

        stageOperation(state, {
            tool: "prune",
            plannedDelta: 100,
            origins: new Map(),
            callIDs: ["c0"],
            ...(ambiguousKey ? { authoredKey: ambiguousKey } : {}),
        })
        stageOperation(state, compressDraft({ manageableToolIds: ["c0"] }))

        const preparedQueue = prepared(state, messages)
        const raw = buildRawMessageIndex(messages)
        const compiled = compileQueue(
            messages,
            buildCompileAddressView(raw, stagedTargetCallIds(preparedQueue.effectiveOps)),
            preparedQueue.effectiveOps,
            currency,
        )
        assert.equal(compiled.valid, true)
        if (!compiled.valid || compiled.empty) assert.fail("the subsumed pair must compile")
        assert.equal(compiled.plan.intents.find((intent) => intent.tool === "prune")?.disposition, "subsumed")
        assert.equal(compiled.plan.commitDraft.outputRevisionDrafts.length, 0)

        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: preparedQueue,
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })

        assert.notEqual(bound, null, "the keyless subsumed intent does not block bind")
        assert.deepEqual(
            bound!.orderedIntentKeys.map((authoredKey) => authoredKey.callId),
            ["call_cmp"],
            "bind records only the keyed compress and fabricates no key for the subsumed prune",
        )
        assert.equal(bound!.outputRevisions.some((revision) => revision.callID === "c0"), false)
    })

    it("rejects the same ambiguously authored prune when the compress preserves it", () => {
        const state = createSessionState()
        const messages = messagesWithAmbiguousPruneAuthor()
        const ambiguousKey = resolveAuthoredKey(messages, "m4", "prune")
        assert.equal(ambiguousKey, null, "fixture obtains absence through the real ambiguity path")

        stageOperation(state, {
            tool: "prune",
            plannedDelta: 100,
            origins: new Map(),
            callIDs: ["c0"],
            ...(ambiguousKey ? { authoredKey: ambiguousKey } : {}),
        })
        stageOperation(
            state,
            compressDraft({ manageableToolIds: ["c0"], preserveCallIds: ["c0"] }),
        )

        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: prepared(state, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })

        assert.equal(bound, null, "the preserved keyless prune fails before commit binding")
        assert.equal(state.pendingDegradeWarnings, 1)
    })

    it("takes its reading from the step's bound effects rather than a fresh scan", () => {
        // Both paths must bind. `null` is a legitimate value — it makes the plan's projection
        // base `current-active-view`, the type-level statement that no provider reading
        // anchors this commit — so the absent case is a real contract, not a degenerate one.
        //
        // BUT "both bind" is not what this test is named for, and asserting only that is what
        // the delta re-audit caught: an implementation that ignored the bound reading entirely
        // would produce a non-null candidate on both branches and pass. The discriminating
        // output is `overflowEffects.projectionBase`, which is exactly where the reading goes,
        // so both branches assert THAT — including the reading's identity, which can only have
        // come from `state.overflowBoundEffects`.
        const withReading = createSessionState()
        const messages = baseMessages()
        ;(withReading as any).overflowBoundEffects = { reading: currency.reading, growthCharge: 0 }
        stageOperation(withReading, compressDraft())
        const boundWithReading: any = bindPreparedQueue({
            state: withReading,
            messages,
            prepared: prepared(withReading, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })
        assert.notEqual(boundWithReading, null)
        assert.equal(boundWithReading.overflowEffects.projectionBase.kind, "provider-reading")
        assert.deepEqual(
            boundWithReading.overflowEffects.projectionBase.reading,
            currency.reading,
            "the bound reading's identity travels into the plan, unaltered",
        )

        // `createSessionState` seeds a fresh `overflowBoundEffects` literal, so the object is
        // always PRESENT and it is the `reading` FIELD that is absent on an unanchored step.
        // That makes `state.overflowBoundEffects?.reading ?? null` a live branch rather than a
        // defensive one, and this the shape production actually reaches.
        const withoutReading = createSessionState()
        assert.equal(
            (withoutReading as any).overflowBoundEffects.reading,
            undefined,
            "fixture precondition: bound effects exist this step, but carry no reading",
        )
        stageOperation(withoutReading, compressDraft())
        const boundWithout: any = bindPreparedQueue({
            state: withoutReading,
            messages,
            prepared: prepared(withoutReading, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })
        assert.notEqual(boundWithout, null, "an unanchored commit still binds")
        // The contrast that makes the pair a test: same inputs but for the bound reading, and
        // the plan's base changes kind. This is the assertion an implementation that ignored
        // `overflowBoundEffects` could not satisfy.
        assert.equal(
            boundWithout.overflowEffects.projectionBase.kind,
            "current-active-view",
            "with no reading bound, the plan is not anchored to one",
        )
        assert.equal(boundWithout.overflowEffects.projectionBase.reading, undefined)
    })
})
