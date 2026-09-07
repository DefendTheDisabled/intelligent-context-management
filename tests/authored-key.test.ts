import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { resolveAuthoredKey } from "../lib/state/staged-queue.js"
import type { WithParts } from "../lib/state/types.js"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * CP-038 §2.14 authored key — the Strain-1 split.
 *
 * `authoredKey` is optional on the staged intent because capture can fail closed. The three
 * handlers should still capture it whenever raw identity is available; these tests pin the
 * identifier-aware path and the name-only fallback. The compiler/bind integration tests
 * separately pin the narrower gate: only counted/record-producing intents require a key.
 */

// --- Handler capture scan (the positive half) --------------------------------

/** The three mutating stage sites. Each stages through `stageOperation`. */
const HANDLERS = [
    "lib/tools/compress.ts",
    "lib/tools/distill.ts",
    "lib/tools/prune-shared.ts",
] as const

/**
 * Count `stageOperation(state, {...})` calls and how many pass `authoredKey`.
 *
 * Covers both spellings the handlers use: an explicit `authoredKey: expr` property and
 * distill's `authoredKey` shorthand (a ShorthandPropertyAssignment still carries `.name`).
 */
function scanStageCalls(source: string): { total: number; withKey: number } {
    const sourceFile = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true)
    let total = 0
    let withKey = 0

    const visit = (node: ts.Node): void => {
        if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "stageOperation"
        ) {
            total++
            let draft = node.arguments[1]
            // Lane 6 validates a named const draft before staging it. Resolve only an
            // actual preceding lexical const, never another same-named object elsewhere.
            if (draft && ts.isIdentifier(draft)) {
                const name = draft.text
                let scope: ts.Node | undefined = node.parent
                let resolved: ts.Expression | undefined
                let found = false
                while (scope && !found) {
                    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
                        for (const statement of scope.statements) {
                            if (statement.getStart() >= node.getStart() || !ts.isVariableStatement(statement)) continue
                            const declaration = statement.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name)
                            if (declaration) {
                                found = true
                                resolved = statement.declarationList.flags & ts.NodeFlags.Const ? declaration.initializer : undefined
                            }
                        }
                    }
                    scope = scope.parent
                }
                draft = resolved!
            }
            if (draft && ts.isObjectLiteralExpression(draft)) {
                const carriesKey = draft.properties.some(
                    (property) =>
                        property.name !== undefined &&
                        (ts.isIdentifier(property.name) ||
                            ts.isStringLiteralLike(property.name)) &&
                        property.name.text === "authoredKey",
                )
                if (carriesKey) withKey++
            }
        }
        ts.forEachChild(node, visit)
    }

    visit(sourceFile)
    return { total, withKey }
}

describe("authored-key capture at the three handlers (Strain-1 positive half)", () => {
    for (const handler of HANDLERS) {
        it(`${handler} passes authoredKey at every stageOperation call`, () => {
            const source = readFileSync(join(ROOT, handler), "utf-8")
            const { total, withKey } = scanStageCalls(source)

            assert.ok(total > 0, `${handler} should contain at least one stageOperation call`)
            assert.equal(
                withKey,
                total,
                `${handler}: ${total - withKey} of ${total} stageOperation call(s) omit authoredKey`,
            )
        })
    }

    it("POSITIVE CONTROL: the scanner reports a stage call that omits authoredKey", () => {
        // Without this, all three assertions above would pass just as well against a
        // scanner that never detects anything — an unverified negative.
        const withKey = `stageOperation(state, { tool: "prune", authoredKey: k })`
        const withoutKey = `stageOperation(state, { tool: "prune" })`

        assert.deepEqual(scanStageCalls(withKey), { total: 1, withKey: 1 })
        assert.deepEqual(scanStageCalls(withoutKey), { total: 1, withKey: 0 })
        assert.deepEqual(scanStageCalls(`const draft = { authoredKey: k }; stageOperation(state, draft)`), { total: 1, withKey: 1 })
        assert.deepEqual(scanStageCalls(`const draft = { tool: "compress" }; stageOperation(state, draft)`), { total: 1, withKey: 0 })
        assert.deepEqual(scanStageCalls(`const draft = { authoredKey: k }; { const draft = {}; stageOperation(state, draft) }`), { total: 1, withKey: 0 })

        // And the shorthand spelling distill.ts uses is genuinely recognized.
        assert.deepEqual(
            scanStageCalls(`stageOperation(state, { tool: "extract-distill", authoredKey })`),
            { total: 1, withKey: 1 },
        )
    })
})

// --- resolveAuthoredKey ------------------------------------------------------

function toolPart(tool: string, callID: string, partId: string) {
    return { type: "tool", tool, callID, id: partId }
}

function msg(id: string, created: number | undefined, parts: unknown[]): WithParts {
    const info: Record<string, unknown> = { id }
    if (created !== undefined) info.time = { created }
    return { info, parts } as unknown as WithParts
}

describe("resolveAuthoredKey (ML-1 / §4.2 CB-3)", () => {
    it("resolves ordinal, part position and identity from raw order", () => {
        const messages = [
            msg("m0", 100, [toolPart("read", "c-read", "p-read")]),
            msg("m1", 250, [
                { type: "text", id: "p-text" },
                toolPart("read", "c-other", "p-other"),
                toolPart("compress", "c-compress", "p-compress"),
            ]),
        ]

        assert.deepEqual(resolveAuthoredKey(messages, "m1", "compress"), {
            messageOrdinal: 1,
            messageCreatedAt: 250,
            messageId: "m1",
            partIndex: 2,
            partId: "p-compress",
            callId: "c-compress",
        })
    })

    it("ignores other tools' parts in the same message", () => {
        const messages = [
            msg("m0", 10, [
                toolPart("prune", "c-prune", "p-prune"),
                toolPart("compress", "c-compress", "p-compress"),
            ]),
        ]

        assert.equal(resolveAuthoredKey(messages, "m0", "prune")?.callId, "c-prune")
        assert.equal(resolveAuthoredKey(messages, "m0", "compress")?.callId, "c-compress")
    })

    it("fails closed when the authoring message is absent from raw", () => {
        const messages = [msg("m0", 10, [toolPart("prune", "c", "p")])]
        assert.equal(resolveAuthoredKey(messages, "missing", "prune"), null)
    })

    it("fails closed when no part matches the tool (0 candidates)", () => {
        const messages = [msg("m0", 10, [toolPart("read", "c", "p")])]
        assert.equal(resolveAuthoredKey(messages, "m0", "prune"), null)
    })

    it("falls back to the name scan and fails closed on ≥2 same-tool parts", () => {
        // The optional invoking identifier is deliberately omitted: this is fallback coverage.
        const messages = [
            msg("m0", 10, [
                toolPart("prune", "c-first", "p-first"),
                toolPart("prune", "c-second", "p-second"),
            ]),
        ]
        assert.equal(resolveAuthoredKey(messages, "m0", "prune"), null)
    })

    it("fails closed when an invoking identifier matches ≥2 same-tool parts", () => {
        const messages = [
            msg("m0", 10, [
                toolPart("prune", "c-duplicate", "p-first"),
                toolPart("prune", "c-duplicate", "p-second"),
            ]),
        ]

        assert.equal(resolveAuthoredKey(messages, "m0", "prune", "c-duplicate"), null)
    })

    it("selects the first same-tool part by the invoking call identifier", () => {
        const messages = [
            msg("m0", 10, [
                toolPart("prune", "c-first", "p-first"),
                toolPart("prune", "c-second", "p-second"),
            ]),
        ]

        assert.equal(resolveAuthoredKey(messages, "m0", "prune", "c-first")?.partId, "p-first")
    })

    it("selects the second same-tool part by the invoking call identifier", () => {
        const messages = [
            msg("m0", 10, [
                toolPart("prune", "c-first", "p-first"),
                toolPart("prune", "c-second", "p-second"),
            ]),
        ]

        assert.equal(
            resolveAuthoredKey(messages, "m0", "prune", "c-second")?.partId,
            "p-second",
        )
    })

    it("does not fall back mid-call when the invoking identifier matches no part", () => {
        const messages = [
            msg("m0", 10, [
                toolPart("prune", "c-prune", "p-prune"),
                toolPart("read", "c-read", "p-read"),
            ]),
        ]

        assert.equal(resolveAuthoredKey(messages, "m0", "prune", "c-missing"), null)
    })

    it("resolves the no-match fixture through the name-only fallback control", () => {
        const messages = [
            msg("m0", 10, [
                toolPart("prune", "c-prune", "p-prune"),
                toolPart("read", "c-read", "p-read"),
            ]),
        ]

        assert.equal(resolveAuthoredKey(messages, "m0", "prune")?.partId, "p-prune")
    })

    it("fails closed when its identified part is malformed and a sibling is well-formed", () => {
        const messages = [
            msg("m0", 10, [
                { type: "tool", tool: "prune", callID: "c-own" },
                toolPart("prune", "c-sibling", "p-sibling"),
            ]),
        ]

        assert.equal(resolveAuthoredKey(messages, "m0", "prune", "c-own"), null)
    })

    it("documents the mixed-state limit inherited by the name-only fallback", () => {
        const messages = [
            msg("m0", 10, [
                { type: "tool", tool: "prune", callID: "c-own" },
                toolPart("prune", "c-sibling", "p-sibling"),
            ]),
        ]

        assert.equal(resolveAuthoredKey(messages, "m0", "prune")?.partId, "p-sibling")
    })

    it("fails closed on an empty messageId", () => {
        const messages = [msg("m0", 10, [toolPart("prune", "c", "p")])]
        assert.equal(resolveAuthoredKey(messages, "", "prune"), null)
    })

    it("skips parts missing callID or part id rather than fabricating identity", () => {
        const messages = [
            msg("m0", 10, [
                { type: "tool", tool: "prune", id: "p-no-call" },
                { type: "tool", tool: "prune", callID: "c-no-part-id" },
            ]),
        ]
        // Both candidates are unusable, so the result is 0 matches — not a partial key.
        assert.equal(resolveAuthoredKey(messages, "m0", "prune"), null)
    })

    it("defaults messageCreatedAt to 0 when the host omits time (validates, never orders)", () => {
        const messages = [msg("m0", undefined, [toolPart("prune", "c", "p")])]
        assert.equal(resolveAuthoredKey(messages, "m0", "prune")?.messageCreatedAt, 0)
    })

    it("tolerates a message with no parts array", () => {
        const messages = [{ info: { id: "m0" } } as unknown as WithParts]
        assert.equal(resolveAuthoredKey(messages, "m0", "prune"), null)
    })
})
