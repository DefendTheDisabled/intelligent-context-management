import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

/**
 * CP-ctx-054 Addendum 1 Rev3 U-T22 — the Fixture Authority Split is exhaustive.
 *
 * Addendum §6.5: "`makePreCutoverOutputSidecar(fixture)` is the only helper allowed to spell
 * non-empty legacy `manage.toolIds`, `manage.origins`, or top-level `extractDistillReplacements`
 * ... Introduce and populate the test-only Fixture Authority Split before Lane 6." The prior
 * Lane-2 pass established this as an ASSERTED manual census (53 sites across 16 named files).
 * The integration review's Fix 6 requires the SAME property as an EXECUTABLE gate: a scan that
 * enumerates every test file itself, rather than trusting a one-time manual count to still hold
 * after the next edit.
 *
 * WHAT IT IS AND IS NOT. The scan is SYNTACTIC: `ts.createSourceFile` with no program, so there
 * is no type checker and no way to follow a value through a variable binding or an aliased
 * reference. That is a real, disclosed limitation, not a hidden one — every rule below matches
 * the DIRECT literal/call/assignment shapes the actual sites used, not arbitrary dataflow. A
 * seed indirected through an intermediate variable (`const arr = [...]; x.manage.toolIds =
 * arr`) would not be caught.
 *
 * THIS SCAN EARNED ITS KEEP ON FIRST RUN. The Addendum §6.5 manual census found 53 sites; the
 * prior Lane-2 pass additionally found ONE beyond-census assignment by manual reading
 * (`fork-state.test.ts`'s `disk.manage.toolIds = [...]`). Running this executable scanner for
 * the first time found a SECOND beyond-census assignment the manual census and the manual
 * beyond-census check both missed (`fork-state.test.ts`'s `existing.manage.toolIds =
 * ["preexisting"]`, inside a later, unrelated test). Both are now fixed and this gate is clean.
 * That a syntactic, dependency-free scan outperformed two rounds of manual review is the
 * concrete argument for Fix 6 existing as an executable gate rather than an asserted count.
 *
 * THE FOUR RULES (`file:line`, tagged by which rule fired) — each covers BOTH `toolIds` and
 * `origins` (and, where applicable, `extractDistillReplacements`), since Addendum §3.11/§6.5
 * and Lane 6 retire all three flat fields together, not `toolIds` alone:
 *   A  direct LIVE mutation call   `<expr>.manage.toolIds.add(...)` / `<expr>.manage.origins.set(...)` /
 *                                  `<expr>.extractDistillReplacements.set(...)`
 *   B  direct LIVE assignment      `<expr>.manage.toolIds = RHS` / `<expr>.manage.origins = RHS` /
 *                                  `<expr>.extractDistillReplacements = RHS`
 *                                  (violation unless RHS is empty or itself calls the helper —
 *                                  this is the rule that catches the assignment-style sites
 *                                  found beyond the original manual census)
 *   C  serialized `manage`/`prune` object literal with a non-empty `toolIds` array and/or a
 *      non-empty `origins` object, written bare rather than through the helper
 *   D  serialized top-level `extractDistillReplacements` object literal, non-empty, written
 *      bare rather than through the helper
 *
 * HELPER-CALL ARGUMENTS ARE PERMITTED BY CONSTRUCTION. Rules C and D only fire when the
 * matched node is NOT lexically nested inside a call to `makePreCutoverOutputSidecar`
 * (`isInsideHelperCall`); Rule B exempts an RHS that calls the helper anywhere in its own
 * expression tree (`containsHelperCall`). This is why the real fixture module's call sites
 * (`...makePreCutoverOutputSidecar({ toolIds: [...] })`) never trigger C/D, and why
 * `x.manage.toolIds = makePreCutoverOutputSidecar({...}).manage!.toolIds` never triggers B.
 *
 * EVERY NEGATIVE PASSES A POSITIVE CONTROL (the "gate calibration" block below): each rule is
 * fired at a source that genuinely violates it and at a legitimate look-alike, requiring
 * opposite results — including a restoring-mutation pair (bad → violation; the SAME shape
 * routed through the helper → clean) for every rule, and a direct proof that the fixture
 * module's OWN real implementation would be flagged by the raw rule-checker (so the file-path
 * exemption is doing real work, not vacuously passing over an instrument that never fires).
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TESTS_DIR = join(ROOT, "tests")
const FIXTURE_MODULE = "tests/output-authority-fixtures.ts"
const HELPER_NAME = "makePreCutoverOutputSidecar"

function rel(path: string): string {
    return relative(ROOT, path).replaceAll("\\", "/")
}

function sourceFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((entry) => {
        const path = join(directory, entry)
        return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : []
    })
}

function parse(path: string, source: string): ts.SourceFile {
    return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

function endsWithProperty(expression: ts.Expression, name: string): boolean {
    return ts.isPropertyAccessExpression(expression) && expression.name.text === name
}

function ownerOf(expression: ts.Expression): ts.Expression | undefined {
    return ts.isPropertyAccessExpression(expression) ? expression.expression : undefined
}

function propName(name: ts.PropertyName): string | undefined {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text
    return undefined
}

function isEmptyLiteral(expression: ts.Expression): boolean {
    if (ts.isArrayLiteralExpression(expression)) return expression.elements.length === 0
    if (ts.isObjectLiteralExpression(expression)) return expression.properties.length === 0
    return false
}

function isHelperCall(node: ts.Node): boolean {
    return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === HELPER_NAME
}

/** Is `node` lexically nested inside a call to the helper (an ancestor is that CallExpression)? */
function isInsideHelperCall(node: ts.Node): boolean {
    for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
        if (isHelperCall(current)) return true
    }
    return false
}

/** Does `node`'s own expression tree call the helper anywhere (a descendant, or itself)? */
function containsHelperCall(node: ts.Node): boolean {
    if (isHelperCall(node)) return true
    let found = false
    ts.forEachChild(node, (child) => {
        if (!found && containsHelperCall(child)) found = true
    })
    return found
}

function site(file: ts.SourceFile, relPath: string, node: ts.Node, rule: string): string {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file))
    return `${rule} @ ${relPath}:${line + 1}`
}

/**
 * Rules A-D, as documented in the file header. `relPath` is used only for reporting; parsing
 * is purely syntactic over `source`.
 */
function findFixtureAuthorityViolationsInSource(relPath: string, source: string): string[] {
    const file = parse(relPath, source)
    const found: string[] = []

    function visit(node: ts.Node): void {
        // Rule A — direct live `.add(...)` / `.set(...)` calls. `manage.origins` uses `.set`
        // just like `extractDistillReplacements`, so both are checked under the same branch,
        // distinguished by which two-level owner chain (`manage.origins` vs bare
        // `extractDistillReplacements`) precedes the call.
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const callee = node.expression
            if (callee.name.text === "add") {
                const owner = callee.expression
                const ownerOwner = ownerOf(owner)
                if (endsWithProperty(owner, "toolIds") && ownerOwner && endsWithProperty(ownerOwner, "manage")) {
                    found.push(site(file, relPath, node, "A:manage.toolIds.add"))
                }
            }
            if (callee.name.text === "set") {
                const owner = callee.expression
                const ownerOwner = ownerOf(owner)
                if (endsWithProperty(owner, "origins") && ownerOwner && endsWithProperty(ownerOwner, "manage")) {
                    found.push(site(file, relPath, node, "A:manage.origins.set"))
                }
                if (endsWithProperty(owner, "extractDistillReplacements")) {
                    found.push(site(file, relPath, node, "A:extractDistillReplacements.set"))
                }
            }
        }

        // Rule B — direct live assignment. Exempt when the RHS is empty or itself calls the
        // helper (covers `x.manage.toolIds = makePreCutoverOutputSidecar({...}).manage!.toolIds`
        // — the exact beyond-census pattern this rule exists to both permit-when-safe and
        // catch-when-bare).
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            let ruleTag: string | undefined
            const leftOwner = ownerOf(node.left)
            if (endsWithProperty(node.left, "toolIds") && leftOwner && endsWithProperty(leftOwner, "manage")) {
                ruleTag = "B:manage.toolIds="
            } else if (endsWithProperty(node.left, "origins") && leftOwner && endsWithProperty(leftOwner, "manage")) {
                ruleTag = "B:manage.origins="
            } else if (endsWithProperty(node.left, "extractDistillReplacements")) {
                ruleTag = "B:extractDistillReplacements="
            }
            if (ruleTag && !containsHelperCall(node.right) && !isEmptyLiteral(node.right)) {
                found.push(site(file, relPath, node, ruleTag))
            }
        }

        // Rule C — serialized `manage`/`prune` object literal with a non-empty `toolIds` array
        // and/or a non-empty `origins` object, NOT nested inside a helper call. Both checks
        // share the same outer exemption (`!isInsideHelperCall(node)` on the `manage`/`prune`
        // key itself), so a `origins` fragment inside a helper call is permitted exactly like
        // a `toolIds` one is.
        if (
            ts.isPropertyAssignment(node) &&
            (propName(node.name) === "manage" || propName(node.name) === "prune") &&
            ts.isObjectLiteralExpression(node.initializer) &&
            !isInsideHelperCall(node)
        ) {
            const containerName = propName(node.name)
            for (const prop of node.initializer.properties) {
                if (
                    ts.isPropertyAssignment(prop) &&
                    propName(prop.name) === "toolIds" &&
                    ts.isArrayLiteralExpression(prop.initializer) &&
                    prop.initializer.elements.length > 0
                ) {
                    found.push(site(file, relPath, node, `C:${containerName}.toolIds`))
                }
                if (
                    ts.isPropertyAssignment(prop) &&
                    propName(prop.name) === "origins" &&
                    ts.isObjectLiteralExpression(prop.initializer) &&
                    prop.initializer.properties.length > 0
                ) {
                    found.push(site(file, relPath, node, `C:${containerName}.origins`))
                }
            }
        }

        // Rule D — serialized top-level `extractDistillReplacements` object, non-empty, NOT
        // nested inside a helper call.
        if (
            ts.isPropertyAssignment(node) &&
            propName(node.name) === "extractDistillReplacements" &&
            ts.isObjectLiteralExpression(node.initializer) &&
            node.initializer.properties.length > 0 &&
            !isInsideHelperCall(node)
        ) {
            found.push(site(file, relPath, node, "D:extractDistillReplacements"))
        }

        ts.forEachChild(node, visit)
    }

    visit(file)
    return found
}

function scan(): string[] {
    return sourceFiles(TESTS_DIR).flatMap((path) => {
        const relPath = rel(path)
        if (relPath === FIXTURE_MODULE) return []
        return findFixtureAuthorityViolationsInSource(relPath, readFileSync(path, "utf8"))
    })
}

describe("CP-ctx-054 Addendum 1 Rev3 U-T22 — the Fixture Authority Split is exhaustive", () => {
    it("finds zero direct non-empty legacy output-authority seeds outside the fixture module", () => {
        const violations = scan()
        assert.deepEqual(
            violations,
            [],
            `every non-empty manage.toolIds/extractDistillReplacements seed must route through ` +
                `${FIXTURE_MODULE}'s two helpers:\n${violations.join("\n")}`,
        )
    })
})

describe("U-T22 — the fixture module's own path exemption does real work", () => {
    it("the fixture module's real implementation WOULD be flagged by the raw rule-checker", () => {
        // Proves the exemption below excludes a genuinely rule-matching file, not a file the
        // rules were never going to touch — `output-authority-fixtures.ts` implements exactly
        // the `.manage.toolIds.add(...)` / `.extractDistillReplacements.set(...)` shapes Rule A
        // looks for, by design (that IS `seedCurrentOutputRepresentation`'s job).
        const path = join(ROOT, FIXTURE_MODULE)
        const found = findFixtureAuthorityViolationsInSource(FIXTURE_MODULE, readFileSync(path, "utf8"))
        assert.ok(
            found.length > 0,
            "the fixture module should trip the raw rule-checker — otherwise the file-path " +
                "exemption in scan() is excluding a file that was never going to be flagged, " +
                "which would make the exemption untested",
        )
    })

    it("the real directory scan excludes the fixture module by path and is clean", () => {
        assert.deepEqual(scan(), [])
    })
})

// =============================================================================
// GATE CALIBRATION — each rule fired at a real violation and at a legitimate look-alike
// =============================================================================

describe("U-T22 — gate calibration", () => {
    const synthetic = (name: string) => `tests/${name}`

    it("POSITIVE (Rule A, add): catches a direct live manage.toolIds.add outside the fixture module", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-add.test.ts"),
            'state.manage.toolIds.add("call-x")',
        )
        assert.deepEqual(found, ["A:manage.toolIds.add @ tests/reintroduce-add.test.ts:1"])
    })

    it("POSITIVE (Rule A, set): catches a direct live extractDistillReplacements.set outside the fixture module", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-set.test.ts"),
            'state.extractDistillReplacements.set("call-x", "text")',
        )
        assert.deepEqual(found, ["A:extractDistillReplacements.set @ tests/reintroduce-set.test.ts:1"])
    })

    it("POSITIVE (Rule A, origins.set): catches a direct live manage.origins.set outside the fixture module", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-origins-set.test.ts"),
            'state.manage.origins.set("call-x", origin)',
        )
        assert.deepEqual(found, ["A:manage.origins.set @ tests/reintroduce-origins-set.test.ts:1"])
    })

    it("POSITIVE (Rule B): catches the assignment-style direct seed found beyond the original census", () => {
        // The exact beyond-census shape this gate exists to catch: fork-state.test.ts's
        // original `disk.manage.toolIds = ["disk-call"]`, before it was routed through the
        // helper in this correction pass.
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-assign.test.ts"),
            'disk.manage.toolIds = ["disk-call"]',
        )
        assert.deepEqual(found, ["B:manage.toolIds= @ tests/reintroduce-assign.test.ts:1"])
    })

    it("RESTORING MUTATION (Rule B): the same assignment routed through the helper is clean", () => {
        const bad = 'disk.manage.toolIds = ["disk-call"]'
        assert.equal(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), bad).length, 1)
        const fixed = 'disk.manage.toolIds = makePreCutoverOutputSidecar({ toolIds: ["disk-call"] }).manage!.toolIds'
        assert.deepEqual(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), fixed), [])
    })

    it("POSITIVE (Rule B, origins=): catches a direct non-empty manage.origins assignment", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-origins-assign.test.ts"),
            'existing.manage.origins = { "call-x": { source: "prune", originMessageId: "m1" } }',
        )
        assert.deepEqual(found, ["B:manage.origins= @ tests/reintroduce-origins-assign.test.ts:1"])
    })

    it("RESTORING MUTATION (Rule B, origins=): the same assignment routed through the helper is clean", () => {
        const bad = 'existing.manage.origins = { "call-x": { source: "prune", originMessageId: "m1" } }'
        assert.equal(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), bad).length, 1)
        const fixed =
            'existing.manage.origins = makePreCutoverOutputSidecar({ toolIds: [], origins: { "call-x": { source: "prune", originMessageId: "m1" } } }).manage!.origins'
        assert.deepEqual(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), fixed), [])
    })

    it("POSITIVE (Rule C, manage key): catches a bare serialized manage.toolIds object literal", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-manage-literal.test.ts"),
            ["const fixture = {", '    manage: { toolIds: ["a"], origins: {} },', "}"].join("\n"),
        )
        assert.deepEqual(found, ["C:manage.toolIds @ tests/reintroduce-manage-literal.test.ts:2"])
    })

    it("POSITIVE (Rule C, prune key): catches a bare serialized pre-rename prune.toolIds object literal", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-prune-literal.test.ts"),
            ["const fixture = {", '    prune: { toolIds: ["a", "b"], origins: {} },', "}"].join("\n"),
        )
        assert.deepEqual(found, ["C:prune.toolIds @ tests/reintroduce-prune-literal.test.ts:2"])
    })

    it("RESTORING MUTATION (Rule C): the same literal routed through the helper is clean", () => {
        const bad = ["const fixture = {", '    manage: { toolIds: ["a"], origins: {} },', "}"].join("\n")
        assert.equal(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), bad).length, 1)
        const fixed = [
            "const fixture = {",
            '    ...makePreCutoverOutputSidecar({ toolIds: ["a"], origins: {} }),',
            "}",
        ].join("\n")
        assert.deepEqual(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), fixed), [])
    })

    it("POSITIVE (Rule C, manage.origins): catches a bare serialized manage.origins object literal", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-manage-origins-literal.test.ts"),
            [
                "const fixture = {",
                '    manage: { toolIds: [], origins: { a: { source: "prune", originMessageId: "m1" } } },',
                "}",
            ].join("\n"),
        )
        assert.deepEqual(found, ["C:manage.origins @ tests/reintroduce-manage-origins-literal.test.ts:2"])
    })

    it("RESTORING MUTATION (Rule C, origins): the same literal routed through the helper is clean", () => {
        const bad = [
            "const fixture = {",
            '    manage: { toolIds: [], origins: { a: { source: "prune", originMessageId: "m1" } } },',
            "}",
        ].join("\n")
        assert.equal(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), bad).length, 1)
        const fixed = [
            "const fixture = {",
            '    ...makePreCutoverOutputSidecar({ toolIds: [], origins: { a: { source: "prune", originMessageId: "m1" } } }),',
            "}",
        ].join("\n")
        assert.deepEqual(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), fixed), [])
    })

    it("POSITIVE (Rule D): catches a bare top-level non-empty extractDistillReplacements object", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reintroduce-replacements.test.ts"),
            ["const fixture = {", '    extractDistillReplacements: { "call-a": "text" },', "}"].join("\n"),
        )
        assert.deepEqual(found, ["D:extractDistillReplacements @ tests/reintroduce-replacements.test.ts:2"])
    })

    it("RESTORING MUTATION (Rule D): the same object routed through the helper is clean", () => {
        const bad = ["const fixture = {", '    extractDistillReplacements: { "call-a": "text" },', "}"].join("\n")
        assert.equal(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), bad).length, 1)
        const fixed = [
            "const fixture = {",
            '    ...makePreCutoverOutputSidecar({ extractDistillReplacements: { "call-a": "text" } }),',
            "}",
        ].join("\n")
        assert.deepEqual(findFixtureAuthorityViolationsInSource(synthetic("x.test.ts"), fixed), [])
    })

    // --- NEGATIVE / discrimination controls: legitimate look-alikes must NOT be flagged ---

    it("NEGATIVE: an empty manage.toolIds array literal is not a seed", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("empty-manage.test.ts"),
            ["const fixture = {", "    manage: { toolIds: [], origins: {} },", "}"].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: an empty extractDistillReplacements object is not a seed", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("empty-replacements.test.ts"),
            ["const fixture = {", "    extractDistillReplacements: {},", "}"].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: an empty manage.origins object literal is not a seed", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("empty-origins.test.ts"),
            ["const fixture = {", "    manage: { toolIds: [], origins: {} },", "}"].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: an empty-array assignment is not a seed", () => {
        const found = findFixtureAuthorityViolationsInSource(synthetic("empty-assign.test.ts"), "x.manage.toolIds = []")
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: an empty-object origins assignment is not a seed", () => {
        const found = findFixtureAuthorityViolationsInSource(synthetic("empty-origins-assign.test.ts"), "x.manage.origins = {}")
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: reading (.get) manage.origins is not writing (.set)", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("origins-reader.test.ts"),
            'const existing = state.manage.origins.get("x")',
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: reading (.has) is not writing (.add)", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("reader.test.ts"),
            'if (state.manage.toolIds.has("x")) { /* ... */ }',
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: a differently-named nested property does not match manage.toolIds.add", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("look-alike-a.test.ts"),
            ['state.manage.origins.add("x")', 'someOtherObject.toolIds.add("x")'].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: an unrelated object literal's manage key with a non-array toolIds is not a seed", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("look-alike-b.test.ts"),
            ["const fixture = {", "    manage: { toolIds: someVariable, origins: {} },", "}"].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("NEGATIVE: helper-call argument literals are permitted at every rule's shape, all at once", () => {
        const found = findFixtureAuthorityViolationsInSource(
            synthetic("legit-fixture.test.ts"),
            [
                "const fixture = {",
                "    ...makePreCutoverOutputSidecar({",
                '        toolIds: ["a", "b"],',
                '        origins: { a: { source: "prune", originMessageId: "m1" } },',
                '        extractDistillReplacements: { a: "replacement text" },',
                "    }),",
                "    compressSummaries: [],",
                "}",
            ].join("\n"),
        )
        assert.deepEqual(found, [])
    })

    it("sanity: the checker distinguishes clean and dirty synthetic source in one pass", () => {
        const clean = findFixtureAuthorityViolationsInSource(synthetic("clean.test.ts"), "const x = 1")
        const dirty = findFixtureAuthorityViolationsInSource(synthetic("dirty.test.ts"), 'state.manage.toolIds.add("x")')
        assert.deepEqual(clean, [])
        assert.equal(dirty.length, 1)
    })
})
