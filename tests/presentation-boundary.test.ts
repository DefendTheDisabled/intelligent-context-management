import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

/**
 * CP-038 AM-6 / §4.16 — the canonical/presentation static gate.
 *
 * AM-6 is two sentences and this file is one assertion for each:
 *
 *   "Canonical body mutation is confined to the materializer/`apply-management`."
 *   "Post-materialization append/output-replacement mutation is confined to
 *    `request-presentation.ts`."
 *
 * CP-ctx-074 ports that boundary: Core owns historical presentation; the
 * retained applier only appends allow-delivery tail messages. Detached v2
 * policy/counting adapters are named below, never exempted by directory.
 *
 * WHY THIS FILE LANDS LAST. Its value is concentrated in a boundary guarantee, and that
 * guarantee is all-or-nothing: a gate that passes while only some presentation paths are
 * rerouted certifies a property that does not hold, and a wave-end audit would read the green
 * as evidence the boundary holds. A *false* guarantee is worse than an absent one. So this
 * file was written only after every live append/replace path already routed through the
 * module — it has never certified a partially-rerouted surface.
 *
 * WHAT IT IS AND IS NOT. The scan is SYNTACTIC: `ts.createSourceFile` with no program, so
 * there is no type checker and no way to ask "is this receiver a `WithParts[]`". That is a
 * real limitation and the design answers it rather than hiding it — the load-bearing half is
 * the EXACT expected-site list. A new mutation anywhere in `lib/` changes that list and fails,
 * whatever it is named. Counts are pinned per site (`file#function×N`) so a second mutation
 * inside an already-listed function cannot hide behind the first, and no line numbers appear
 * anywhere, so ordinary drift never breaks it.
 *
 * EVERY NEGATIVE PASSES A POSITIVE CONTROL. A scan that silently matches nothing reports a
 * clean boundary and a broken instrument identically. Each rule below is therefore fired at a
 * synthetic source that genuinely violates it and at one that legitimately resembles a
 * violation, requiring opposite results. Resemblance is the point: `const messages: string[]`
 * pushed with a template literal LOOKS exactly like a message append to a syntactic scan.
 *
 * WHAT IT DOES NOT SEE. This is the R1–R4 syntax census below and the separate R5
 * constructor census, not an ownership/type/alias analysis or a list of every possible
 * write. A green run does not establish whole-valuation purity. In particular:
 *
 *   1. WHOLESALE PART-ARRAY REPLACEMENT — `msg.parts = [...]`. R3 sees `.parts.push(...)`,
 *      never assignment to `.parts` itself. This is canonical message-STRUCTURE mutation and
 *      falls outside §4.16's three presentation classes.
 *
 *   2. INPUT AND RECEIVER ALIASES — R1 matches output, not tool input; R4 requires a
 *      part-shaped receiver name. Neither follows aliases. Canonical input scrubs remain
 *      copy-on-write, while v2 valuation also overlays detached input copies outside the
 *      materializer. Their ownership needs source review and writable-input regressions,
 *      not an inference from this gate. Borrowed input/evidence references are not made
 *      universally immutable by listing the function that currently does not write them.
 *
 * A rule for (2) was considered and deliberately NOT added, on this file's own standard.
 * The existing scrubs mutate through an ALIAS (`const input = part.state.input; ...;
 * input[key] = ...`), which a syntactic scan with no type checker cannot follow back to
 * `.state.input`. A rule matching the direct chain would pin the single site it can see and
 * pass silently over the aliases and copy-on-write construction — certifying coverage it lacks. That
 * is the false-guarantee failure WHY THIS FILE LANDS LAST refuses, so the scope is disclosed
 * instead of half-gated. Closing (2) properly needs a type-aware pass, not another regex.
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LIB = join(ROOT, "lib")

const PRESENTATION = "lib/messages/request-presentation.ts"
/** AM-4: the sole canonical managed-representation mutators. */
const CANONICAL = ["lib/messages/active-representation.ts", "lib/messages/apply-management.ts"]
/**
 * Outside both sets by pipeline position, not by exemption. `stripHallucinations` runs at
 * `hooks.ts:1414`, BEFORE `applyManagement` at `:1504`, so it is pre-materialization and
 * outside §4.16's "post-materialization" scope entirely. It also only ever REMOVES ICM's own
 * vocabulary that the model echoed back. Named here rather than allowlisted by file, so any
 * other mutation added to `messages/utils.ts` still fails the gate.
 */
const PRE_MATERIALIZATION = ["lib/messages/utils.ts#stripHallucinations"]

/** C-6's detached policy shadow is not the provider request. Row construction/folding,
 * source-only cleaning and frozen Core-record readback are explicit adapter boundaries,
 * not additional authorities for deciding a managed representation. Exact functions AND
 * counts stay pinned; another writer in either file still fails this census. */
const POLICY_VIEW = [
    "lib/host/v2/evidence.ts#mapRow",
    "lib/host/v2/evidence.ts#mapRows",
    // Cost fix S1: cleanSources is copy-on-write and no longer writes a part; not allowlisted.
    "lib/host/v2/policy-view.ts#applyFrozen",
    // Q-AF's detached shadow keeps Core's empty checkpoint frame; no policy text is authored here.
    "lib/host/v2/policy-view.ts#blankSummaryFrame",
]

/** M2a's invocation-local counting/counterfactual views never become the provider
 * request. Each receiver was source-audited; mutable policy-container isolation has
 * separate runtime tests. Exact functions/counts, never a host/v2 file exemption. */
const COUNTING_VALUATION = [
    "lib/host/v2/canonical-counting.ts#canonicalCountingView",
    // Cost fix S1: render builds its counting form copy-on-write; it no longer writes a part.
    "lib/host/v2/application-accounting.ts#applicationCountingView",
    // CP-ctx-087 C13: applicationCountingView's helper places a dropped carrier's row label on its own
    // structuredClone of the frame's messages (the counterfactual), never on a request or a stored part.
    "lib/host/v2/application-accounting.ts#placeRowLabel",
    // R5 (necessity): project's floor-only correlation clone, built lazily on first use; it strips
    // floor suffixes from its own structuredClone of the view's messages only.
    "lib/host/v2/accounting.ts#correlated",
    "lib/host/v2/accounting.ts#value",
    // Actual accepted-revision products remain detached; host-v2-floor's R81 writable-input witness.
    "lib/host/v2/accounting.ts#revalue",
    // Withholding valuation writes only cloneView's detached message/part tree.
    "lib/host/v2/floor.ts#replaceIn",
]

function sourceFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((entry) => {
        const path = join(directory, entry)
        return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : []
    })
}

function rel(path: string): string {
    return relative(ROOT, path).replaceAll("\\", "/")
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

function site(path: string, node: ts.Node): string {
    return `${rel(path)}#${enclosingFunctionName(node)}`
}

function parse(path: string, source: string): ts.SourceFile {
    return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

/** Names declared in this file with an explicit `string[]` annotation. */
function stringArrayLocals(file: ts.SourceFile): Set<string> {
    const names = new Set<string>()
    function visit(node: ts.Node): void {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.type) {
            let type: ts.TypeNode = node.type
            if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword) {
                type = type.type
            }
            if (ts.isArrayTypeNode(type) && type.elementType.kind === ts.SyntaxKind.StringKeyword) {
                names.add(node.name.text)
            }
        }
        ts.forEachChild(node, visit)
    }
    visit(file)
    return names
}

/** The property-access chain as written, e.g. `c.part.state.output` or `msg.parts`. */
function chain(expression: ts.Expression, file: ts.SourceFile): string {
    return expression.getText(file)
}

function endsWithProperty(expression: ts.Expression, name: string): boolean {
    return ts.isPropertyAccessExpression(expression) && expression.name.text === name
}

/**
 * Every mutation §4.16 governs, as `file#function` sites.
 *
 * R1 tool-output write        `<chain>.state.output = ...`
 * R2 message-array append     `<x>.push(...)` where the receiver reads as a message array
 * R3 part-array append        `<x>.parts.push(...)`
 * R4 part-text write          `<...part...>.text = ...`
 * R5 presentation-message construction  `createSyntheticUserMessage(...)` call sites
 */
function findMutationsInSource(path: string, source: string): string[] {
    const file = parse(path, source)
    const stringArrays = stringArrayLocals(file)
    const found: string[] = []

    const isAssignment = (kind: ts.SyntaxKind): boolean =>
        kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment

    // A push argument that is only string literals cannot be a message or a part. This is what
    // separates a genuine append from a `string[]` accumulator that happens to be named
    // `messages`; the `string[]` annotation check above is the primary discriminator and this
    // is the second, so a local missing its annotation still does not produce a false site.
    const allArgumentsAreStrings = (node: ts.CallExpression): boolean =>
        node.arguments.length > 0 &&
        node.arguments.every(
            (argument) => ts.isStringLiteralLike(argument) || ts.isTemplateExpression(argument),
        )

    function visit(node: ts.Node): void {
        if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) {
            // R1
            if (endsWithProperty(node.left, "output")) {
                const owner = (node.left as ts.PropertyAccessExpression).expression
                if (endsWithProperty(owner, "state")) found.push(site(path, node))
            }
            // R4
            if (endsWithProperty(node.left, "text")) {
                const owner = chain((node.left as ts.PropertyAccessExpression).expression, file)
                if (/part/i.test(owner)) found.push(site(path, node))
            }
        }

        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "push" &&
            !allArgumentsAreStrings(node)
        ) {
            const receiver = node.expression.expression
            const text = chain(receiver, file)
            const bareLocal = ts.isIdentifier(receiver) && stringArrays.has(receiver.text)
            if (!bareLocal) {
                // R2 / R3
                if (/(^|\.)messages$/.test(text) || /(^|\.)parts$/.test(text)) {
                    found.push(site(path, node))
                }
            }
        }

        ts.forEachChild(node, visit)
    }

    visit(file)
    return found
}

function findSyntheticMessageConstructionInSource(path: string, source: string): string[] {
    const file = parse(path, source)
    const found: string[] = []
    function visit(node: ts.Node): void {
        if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "createSyntheticUserMessage"
        ) {
            found.push(site(path, node))
        }
        ts.forEachChild(node, visit)
    }
    visit(file)
    return found
}

/** `file#function×N` — counts pinned, line numbers deliberately absent. */
function tally(sites: string[]): string[] {
    const counts = new Map<string, number>()
    for (const entry of sites) counts.set(entry, (counts.get(entry) ?? 0) + 1)
    return [...counts.entries()].map(([entry, n]) => `${entry}×${n}`).sort()
}

function scan(finder: (path: string, source: string) => string[]): string[] {
    return sourceFiles(LIB).flatMap((path) => finder(path, readFileSync(path, "utf8")))
}

describe("CP-038 AM-6 — canonical and presentation mutation are confined", () => {
    it("confines every §4.16 mutation to the materializer, apply-management, or the presentation module", () => {
        // The property, stated in AM-6's own vocabulary. The pin below is what makes it
        // durable; this is what it MEANS.
        const offenders = [...new Set(scan(findMutationsInSource))]
            .filter((entry) => !PRE_MATERIALIZATION.includes(entry))
            .filter((entry) => !POLICY_VIEW.includes(entry))
            .filter((entry) => !COUNTING_VALUATION.includes(entry))
            .filter((entry) => !CANONICAL.includes(entry.split("#")[0]))

        assert.deepEqual(
            [...new Set(offenders.map((entry) => entry.split("#")[0]))],
            [PRESENTATION],
            `outside the canonical mutators, only ${PRESENTATION} may write presentation bytes:\n${offenders.join("\n")}`,
        )
    })

    it("pins the exact mutation sites, with counts", () => {
        assert.deepEqual(tally(scan(findMutationsInSource)), [
            // --- detached counting/valuation, not provider-presentation authorities ---
            "lib/host/v2/accounting.ts#correlated×1",
            "lib/host/v2/accounting.ts#revalue×1",
            "lib/host/v2/accounting.ts#value×1",
            "lib/host/v2/application-accounting.ts#applicationCountingView×1",
            "lib/host/v2/application-accounting.ts#placeRowLabel×2",
            "lib/host/v2/canonical-counting.ts#canonicalCountingView×8",
            "lib/host/v2/evidence.ts#mapRows×2",
            // Cost fix S2: a skeleton text/reasoning part is pushed by its own arm (lazy leaves).
            "lib/host/v2/evidence.ts#mapRow×4",
            "lib/host/v2/floor.ts#replaceIn×2",
            "lib/host/v2/policy-view.ts#applyFrozen×3",
            "lib/host/v2/policy-view.ts#blankSummaryFrame×1",
            // Cost fix S1: cleanSources and application-accounting's render are copy-on-write; they
            // write no part in place, so they left this census (an in-place write there fails it).
            // --- canonical: the materializer builds the immutable canonical part ---
            "lib/messages/active-representation.ts#withOutput×1",
            // --- canonical: apply-management renders the managed representation ---
            //   projectCandidateModelView         canonical tool forms, including part removal
            //   applyAppliedCallPlaceholders      CP-ctx-077 authoring inputs (copy-on-write)
            //   filterCompressedRanges           array REBUILD, compressed-block view
            //   writeCanonicalAsyncRegions       CP-040 §4.5 — the async-region canonical part
            //
            // The region entry is the SECOND occurrence class to reach this list, and it is a
            // `part.text` write rather than a `part.state.output` one because a callback region
            // lives in the text part of a synthetic user message. AM-6's single authority is
            // per OCCURRENCE CLASS (§3.5.4): the tool-output class resolves and materializes in
            // `active-representation.ts`, the async-region class in `async-task-return.ts`, and
            // BOTH render through `apply-management.ts`. This entry is what makes a third
            // derivation site fail rather than pass unnoticed.
            // Lane 6 deleted the three flat body mutators; withOutput above remains
            // the canonical body writer. Reintroducing a retired site now fails this census.
            "lib/messages/apply-management.ts#filterCompressedRanges×1",
            "lib/messages/apply-management.ts#writeCanonicalAsyncRegions×1",
            // --- v2 allow-delivery tail only; Core owns historical labels/WH ---
            // Old output/part mutators were deleted, not granted an exception.
            "lib/messages/request-presentation.ts#applyRequestPresentation×1",
            // --- pre-materialization: hooks.ts:1414, before applyManagement at :1504 ---
            "lib/messages/utils.ts#stripHallucinations×2",
        ])
    })

    it("pins who may construct a presentation message at all", () => {
        // R2's receiver rule is syntactic, so a local array under a different name could carry
        // an append past it — `filterCompressedRanges` already pushes onto a local called
        // `result`. This closes that by pinning the constructor instead of the container:
        // an ICM synthetic user message has exactly one factory, and these are its callers.
        assert.deepEqual(tally(scan(findSyntheticMessageConstructionInSource)), [
            "lib/messages/apply-management.ts#filterCompressedRanges×1",
            "lib/messages/inject.ts#insertManagementContext×2",
        ])
    })
})

describe("CP-038 AM-6 — the presentation module cannot reach a forbidden source", () => {
    const path = join(ROOT, "lib", "messages", "request-presentation.ts")
    const source = readFileSync(path, "utf8")
    const file = parse(path, source)

    it("imports nothing at runtime", () => {
        // AM-6 forbids presentation code importing journals, raw-host body readers, boundary
        // matchers, or the materializer as a source. Rather than police a list that a new
        // module could fall outside of, the module is proved to have NO value imports at all:
        // every import is erased, so there is no runtime edge to anything.
        const declarations = file.statements.filter(ts.isImportDeclaration)
        assert.ok(declarations.length > 0, "positive control: the scan found the import section")

        const valueImports = declarations.filter((declaration) => {
            const clause = declaration.importClause
            if (!clause) return true // bare side-effect import
            if (clause.isTypeOnly) return false
            const bindings = clause.namedBindings
            if (bindings && ts.isNamedImports(bindings)) {
                return !bindings.elements.every((element) => element.isTypeOnly)
            }
            return true
        })

        assert.deepEqual(
            valueImports.map(
                (declaration) => (declaration.moduleSpecifier as ts.StringLiteral).text,
            ),
            [],
            "a value import gives presentation code a runtime edge it must not have",
        )
        assert.deepEqual(
            declarations
                .map((declaration) => (declaration.moduleSpecifier as ts.StringLiteral).text)
                .sort(),
            ["../logger", "../state"],
            "type surface is pinned so a new dependency is reviewed rather than absorbed",
        )
    })

    it("has no dynamic import or require escape", () => {
        // The one bypass a static import check cannot see. `await import(...)` would restore
        // exactly the runtime edge the assertion above retires.
        const dynamic: string[] = []
        function visit(node: ts.Node): void {
            if (ts.isCallExpression(node)) {
                if (node.expression.kind === ts.SyntaxKind.ImportKeyword) dynamic.push("import()")
                if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
                    dynamic.push("require()")
                }
            }
            ts.forEachChild(node, visit)
        }
        visit(file)
        assert.deepEqual(dynamic, [])
    })

    it("keeps retired historical-part mutators absent from the v2 tail applier", () => {
        const functions = file.statements.filter(ts.isFunctionDeclaration).map((node) => node.name?.text)
        assert.deepEqual(functions, ["applyRequestPresentation"])
    })
})

// =============================================================================
// CONTROLS — each rule fired at a real violation and at a legitimate look-alike
// =============================================================================

describe("CP-038 AM-6 — gate calibration", () => {
    const synthetic = (name: string) => join(ROOT, "lib", "messages", name)

    it("POSITIVE: catches each presentation mutation reintroduced outside the module", () => {
        const found = findMutationsInSource(
            synthetic("inject.ts"),
            [
                "function reintroduce(state: any, messages: any[], base: any) {",
                "    messages.push(createSyntheticUserMessage(base, content, undefined, seed))",
                "    message.parts.push(createSyntheticTextPart(message, tag, seed))",
                "    p.state.output = buildOverflowReplacementNotice(p.callID, entry)",
                "    part.text = part.text + tag",
                "}",
            ].join("\n"),
        )

        assert.deepEqual(tally(found), ["lib/messages/inject.ts#reintroduce×4"])
    })

    it("POSITIVE: catches a message minted outside the two permitted constructors", () => {
        const found = findSyntheticMessageConstructionInSource(
            synthetic("overflow-protection.ts"),
            "function sneak(base: any) { return createSyntheticUserMessage(base, text) }",
        )
        assert.deepEqual(tally(found), ["lib/messages/overflow-protection.ts#sneak×1"])
    })

    it("NEGATIVE: a string accumulator named `messages` or `parts` is not an append", () => {
        // The look-alike that makes this test discriminating rather than decorative. Both of
        // these exist in production today (`config.ts`, `logger.ts`, `commands/promote.ts`)
        // and a rule keyed on the receiver's NAME alone would report all three.
        const found = findMutationsInSource(
            synthetic("look-alike.ts"),
            [
                "function format(invalidKeys: string[], data: any) {",
                "    const messages: string[] = []",
                "    messages.push(`Unknown keys: ${invalidKeys.join(', ')}`)",
                "    messages.push(...additionalMessages.slice(0, 3))",
                "    const parts: string[] = []",
                "    parts.push(`${key}=${value}`)",
                "    return messages.join(' ') + parts.join(' ')",
                "}",
            ].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: reading a tool output is not writing one", () => {
        const found = findMutationsInSource(
            synthetic("reader.ts"),
            [
                "function read(part: any) {",
                "    if (part.type === 'tool' && typeof part.state.output === 'string') {",
                "        return part.state.output.length",
                "    }",
                "    return 0",
                "}",
            ].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: a type-only import surface produces no value import", () => {
        const probe = parse(
            synthetic("type-only.ts"),
            [
                'import type { Logger } from "../logger"',
                'import { type SessionState, type WithParts } from "../state"',
            ].join("\n"),
        )
        const valueImports = probe.statements
            .filter(ts.isImportDeclaration)
            .filter((declaration) => {
                const clause = declaration.importClause
                if (!clause) return true
                if (clause.isTypeOnly) return false
                const bindings = clause.namedBindings
                if (bindings && ts.isNamedImports(bindings)) {
                    return !bindings.elements.every((element) => element.isTypeOnly)
                }
                return true
            })
        assert.deepEqual(valueImports, [], "inline `type` specifiers are erased too")
    })

    it("POSITIVE: a value import and a dynamic import are both caught", () => {
        const probe = parse(
            synthetic("leaky.ts"),
            [
                'import type { Logger } from "../logger"',
                'import { deriveCompressionView } from "../state/compress-journal"',
                "async function late() { return await import('./active-representation') }",
            ].join("\n"),
        )
        const valueImports = probe.statements
            .filter(ts.isImportDeclaration)
            .filter((declaration) => {
                const clause = declaration.importClause
                if (!clause) return true
                if (clause.isTypeOnly) return false
                const bindings = clause.namedBindings
                if (bindings && ts.isNamedImports(bindings)) {
                    return !bindings.elements.every((element) => element.isTypeOnly)
                }
                return true
            })
            .map((declaration) => (declaration.moduleSpecifier as ts.StringLiteral).text)

        const dynamic: string[] = []
        function visit(node: ts.Node): void {
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
                dynamic.push("import()")
            }
            ts.forEachChild(node, visit)
        }
        visit(probe)

        assert.deepEqual(valueImports, ["../state/compress-journal"])
        assert.deepEqual(dynamic, ["import()"])
    })
})
