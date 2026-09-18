import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { setContextCount } from "../lib/state/context-count.js"
import { createSessionState, resetSessionState } from "../lib/state/state.js"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LIB = join(ROOT, "lib")

function sourceFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((entry) => {
        const path = join(directory, entry)
        return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : []
    })
}

const COUNT_FIELDS = new Set(["lastTokenCount", "lastTokenCountProvenance"])

function propertyName(expression: ts.Expression): string | null {
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text
    if (ts.isElementAccessExpression(expression)) {
        const argument = expression.argumentExpression
        return argument && ts.isStringLiteralLike(argument) ? argument.text : null
    }
    if (
        ts.isParenthesizedExpression(expression) ||
        ts.isAsExpression(expression) ||
        ts.isTypeAssertionExpression(expression) ||
        ts.isNonNullExpression(expression)
    ) {
        return propertyName(expression.expression)
    }
    return null
}

function assignmentTargetContainsCountField(node: ts.Node): boolean {
    if (ts.isExpression(node) && COUNT_FIELDS.has(propertyName(node) ?? "")) return true
    return node.getChildren().some(assignmentTargetContainsCountField)
}

function objectLiteralContainsCountField(node: ts.Expression): boolean {
    return (
        ts.isObjectLiteralExpression(node) &&
        node.properties.some((property) => {
            if (!property.name) return false
            if (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) {
                return COUNT_FIELDS.has(property.name.text)
            }
            return false
        })
    )
}

function objectLiteralContainsProperty(node: ts.Expression, target: string): boolean {
    return (
        ts.isObjectLiteralExpression(node) &&
        node.properties.some((property) => {
            if (!property.name) return false
            return (
                (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
                property.name.text === target
            )
        })
    )
}

function objectLiteralContainsPairedCountFields(node: ts.ObjectLiteralExpression): boolean {
    const names = new Set(
        node.properties.flatMap((property) => {
            if (!property.name) return []
            if (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) {
                return [property.name.text]
            }
            return []
        }),
    )
    return names.has("lastTokenCount") && names.has("lastTokenCountProvenance")
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
    return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment
}

function findCountMutationsInSource(path: string, source: string): string[] {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const mutations: string[] = []

    function record(node: ts.Node): void {
        const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file))
        mutations.push(`${relative(ROOT, path).replaceAll("\\", "/")}:${line + 1}:${character + 1}`)
    }

    function visit(node: ts.Node): void {
        if (
            ts.isBinaryExpression(node) &&
            isAssignmentOperator(node.operatorToken.kind) &&
            assignmentTargetContainsCountField(node.left)
        ) {
            record(node)
        } else if (
            (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
            (node.operator === ts.SyntaxKind.PlusPlusToken ||
                node.operator === ts.SyntaxKind.MinusMinusToken) &&
            assignmentTargetContainsCountField(node.operand)
        ) {
            record(node)
        } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const owner = node.expression.expression.getText(file)
            const method = node.expression.name.text
            if (
                owner === "Object" &&
                method === "assign" &&
                node.arguments.slice(1).some(objectLiteralContainsCountField)
            ) {
                record(node)
            } else if (
                ((owner === "Object" && method === "defineProperty") ||
                    (owner === "Reflect" && method === "set")) &&
                node.arguments[1] &&
                ts.isStringLiteralLike(node.arguments[1]) &&
                COUNT_FIELDS.has(node.arguments[1].text)
            ) {
                record(node)
            }
        }
        ts.forEachChild(node, visit)
    }

    visit(file)
    return mutations
}

function findCountMutations(path: string): string[] {
    return findCountMutationsInSource(path, readFileSync(path, "utf8"))
}

function enclosingFunctionName(node: ts.Node): string {
    for (let current: ts.Node | undefined = node; current; current = current.parent) {
        if (ts.isFunctionDeclaration(current) && current.name) return current.name.text
        if (ts.isMethodDeclaration(current) && current.name) return current.name.getText()
        if (
            (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) &&
            current.parent &&
            ts.isVariableDeclaration(current.parent) &&
            ts.isIdentifier(current.parent.name)
        ) {
            return current.parent.name.text
        }
    }
    return "<top-level>"
}

function semanticSite(path: string, node: ts.Node): string {
    return `${relative(ROOT, path).replaceAll("\\", "/")}#${enclosingFunctionName(node)}`
}

function findPairedCountObjectLiteralsFromSource(path: string, source: string): string[] {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const constructions: string[] = []
    function visit(node: ts.Node): void {
        if (ts.isObjectLiteralExpression(node) && objectLiteralContainsPairedCountFields(node)) {
            constructions.push(semanticSite(path, node))
        }
        ts.forEachChild(node, visit)
    }
    visit(file)
    return constructions
}

function findPairedCountObjectLiterals(path: string): string[] {
    return findPairedCountObjectLiteralsFromSource(path, readFileSync(path, "utf8"))
}

function findContextAwarenessReplacementsInSource(path: string, source: string): string[] {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const replacements: string[] = []
    // A closed persisted envelope's session metadata contains no count/provenance pair.
    // Prove its factory and lexical binding instead of exempting an entire writer site.
    function isSnapshotMetadata(receiver: ts.Expression, use: ts.Node): boolean {
        if (!ts.isPropertyAccessExpression(receiver) || receiver.name.text !== "session" ||
            !ts.isIdentifier(receiver.expression)) return false
        const binding = receiver.expression.text
        const factories = new Set<string>()
        for (const statement of file.statements) {
            if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
                !/(?:^|\/)persistence(?:\.js)?$/.test(statement.moduleSpecifier.text)) continue
            const imports = statement.importClause?.namedBindings
            if (imports && ts.isNamedImports(imports)) for (const entry of imports.elements) {
                if ((entry.propertyName ?? entry.name).text === "snapshotPersistedSessionState") factories.add(entry.name.text)
            }
        }
        for (let scope: ts.Node | undefined = use.parent; scope; scope = scope.parent) {
            if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
            for (const statement of scope.statements) {
                if (!ts.isVariableStatement(statement)) continue
                for (const declaration of statement.declarationList.declarations) {
                    if (!ts.isIdentifier(declaration.name) || declaration.name.text !== binding) continue
                    const init = declaration.initializer
                    if (declaration.pos >= use.pos || !(statement.declarationList.flags & ts.NodeFlags.Const) ||
                        !init || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression) ||
                        !factories.has(init.expression.text)) return false
                    let replaced = false
                    function inspect(node: ts.Node): void {
                        if (node.pos >= use.pos) return
                        if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind) &&
                            (node.left.getText(file) === binding || node.left.getText(file) === `${binding}.session`)) replaced = true
                        ts.forEachChild(node, inspect)
                    }
                    inspect(scope)
                    return !replaced
                }
            }
        }
        return false
    }
    function record(node: ts.Node): void {
        replacements.push(semanticSite(path, node))
    }
    function visit(node: ts.Node): void {
        if (
            ts.isBinaryExpression(node) &&
            isAssignmentOperator(node.operatorToken.kind) &&
            propertyName(node.left) === "contextAwareness"
        ) {
            if (!ts.isPropertyAccessExpression(node.left) || !isSnapshotMetadata(node.left.expression, node)) record(node)
        } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const owner = node.expression.expression.getText(file)
            const method = node.expression.name.text
            if (
                owner === "Object" &&
                method === "assign" &&
                node.arguments.slice(1).some((argument) =>
                    objectLiteralContainsProperty(argument, "contextAwareness"),
                )
            ) {
                record(node)
            } else if (
                ((owner === "Object" && method === "defineProperty") ||
                    (owner === "Reflect" && method === "set")) &&
                node.arguments[1] &&
                ts.isStringLiteralLike(node.arguments[1]) &&
                node.arguments[1].text === "contextAwareness"
            ) {
                record(node)
            }
        }
        ts.forEachChild(node, visit)
    }
    visit(file)
    return replacements
}

function findContextAwarenessReplacements(path: string): string[] {
    return findContextAwarenessReplacementsInSource(path, readFileSync(path, "utf8"))
}

describe("CP-046 context-count provenance invariant", () => {
    it("pairs measured, derived, and null updates structurally", () => {
        const state = createSessionState()

        setContextCount(state, {
            count: 10_000,
            usagePct: 10,
            provenance: "measured",
            basis: { kind: "establish" },
        })
        assert.deepEqual(
            {
                count: state.contextAwareness.lastTokenCount,
                usagePct: state.contextAwareness.lastUsagePct,
                provenance: state.contextAwareness.lastTokenCountProvenance,
            },
            { count: 10_000, usagePct: 10, provenance: "measured" },
        )

        setContextCount(state, {
            count: 8_000,
            usagePct: null,
            provenance: "derived",
            // This case's duty is the count/usagePct/provenance TRIPLE pairing, not lineage, and it
            // has no predecessor to carry — so it states the producer-independent answer.
            basis: { kind: "establish" },
        })
        assert.deepEqual(
            {
                count: state.contextAwareness.lastTokenCount,
                usagePct: state.contextAwareness.lastUsagePct,
                provenance: state.contextAwareness.lastTokenCountProvenance,
            },
            { count: 8_000, usagePct: null, provenance: "derived" },
        )

        // Deliberately NOT `{ kind: "clear" }`: a null count means "no value available", while
        // clear is session reinitialization and additionally empties both use ledgers (R3). A null
        // count yields a null basis under any disposition, so this states the narrower one.
        setContextCount(state, {
            count: null,
            usagePct: null,
            provenance: null,
            basis: { kind: "establish" },
        })
        assert.equal(state.contextAwareness.lastTokenCount, null)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, null)
    })

    it("keeps whole-object creation and full reset paired at null", () => {
        const state = createSessionState()
        assert.equal(state.contextAwareness.lastTokenCount, null)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, null)

        setContextCount(state, {
            count: 12_000,
            usagePct: 12,
            provenance: "derived",
            basis: { kind: "establish" },
        })
        resetSessionState(state)
        assert.equal(state.contextAwareness.lastTokenCount, null)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, null)
    })

    it("rejects structural count/provenance mutations outside the setter", () => {
        const mutations = sourceFiles(LIB).flatMap(findCountMutations)
        const offenderFiles = [...new Set(mutations.map((entry) => entry.split(":").slice(0, -2).join(":")))]
        const pairedConstructions = sourceFiles(LIB).flatMap(findPairedCountObjectLiterals)
        const awarenessReplacements = sourceFiles(LIB).flatMap(findContextAwarenessReplacements)

        assert.deepEqual(offenderFiles, ["lib/state/context-count.ts"], mutations.join("\n"))
        assert.deepEqual(
            pairedConstructions,
            [
                "lib/state/state.ts#createSessionState",
                "lib/state/state.ts#resetSessionState",
            ],
            "only createSessionState and resetSessionState may construct the pair directly",
        )
        assert.deepEqual(
            awarenessReplacements,
            ["lib/state/state.ts#resetSessionState"],
            "only resetSessionState may replace the whole awareness object",
        )
    })

    it("detects alias, bracket, Object.assign, and Reflect.set bypass forms", () => {
        const mutations = findCountMutationsInSource(
            join(ROOT, "lib", "synthetic-bypass.ts"),
            [
                "const awareness = state.contextAwareness",
                "awareness.lastTokenCount = 1",
                'awareness["lastTokenCountProvenance"] = "measured"',
                "Object.assign(awareness, { lastTokenCount: 2 })",
                'Reflect.set(awareness, "lastTokenCountProvenance", "derived")',
                "state.contextAwareness = { ...awareness, lastTokenCount: 3, lastTokenCountProvenance: 'derived' }",
            ].join("\n"),
        )
        const paired = findPairedCountObjectLiteralsFromSource(
            join(ROOT, "lib", "synthetic-bypass.ts"),
            "state.contextAwareness = { ...awareness, lastTokenCount: 3, lastTokenCountProvenance: 'derived' }",
        )
        const singleFieldReplacement = findContextAwarenessReplacementsInSource(
            join(ROOT, "lib", "synthetic-single-field-bypass.ts"),
            [
                "const next = { ...state.contextAwareness, lastTokenCount: 4 }",
                "state.contextAwareness = next",
            ].join("\n"),
        )

        assert.equal(mutations.length, 4)
        assert.equal(paired.length, 1)
        assert.equal(singleFieldReplacement.length, 1)
        const metadataCase = (declaration: string, extra = "") => findContextAwarenessReplacementsInSource(
            join(ROOT, "lib", "synthetic-metadata.ts"),
            `import { snapshotPersistedSessionState } from "./state/persistence.js";
             function update(state) { ${declaration}; ${extra}; candidate.session.contextAwareness = {}; }`,
        )
        assert.equal(metadataCase("const candidate = snapshotPersistedSessionState(state)").length, 0)
        assert.equal(metadataCase("const candidate = { session: state }").length, 1, "same spelling is not metadata provenance")
        assert.equal(metadataCase("const candidate = snapshotPersistedSessionState(state)", "candidate.session = state").length, 1, "replacing the metadata receiver invalidates the proof")
    })
})
