import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const flatManage = new Set(["toolIds", "origins", "revisions"])

function member(node: ts.Node): string | undefined {
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) return node.argumentExpression.text
}

function inventory(path: string, text: string, summaries = false): string[] {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    const result: string[] = []
    function visit(node: ts.Node): void {
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
            const key = member(node)
            const field = summaries ? key === "compressSummaries" ? key : undefined
                : key === "extractDistillReplacements" ? key
                : key && flatManage.has(key) && member(node.expression) === "manage" ? `manage.${key}` : undefined
            if (field) {
                let owner: ts.Node | undefined = node.parent
                while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent
                const name = owner && ts.isFunctionDeclaration(owner) ? owner.name?.getText(file) : "module"
                result.push(`${path}:${name}:${field}`)
            }
        }
        ts.forEachChild(node, visit)
    }
    visit(file)
    return result
}

function sources(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name)
        return entry.isDirectory() ? sources(path) : entry.name.endsWith(".ts") ? [path] : []
    })
}

test("Lane 6 direct/literal flat-access inventory is confined to exact historical sites", () => {
    const actual = [...["server.ts", "tui.ts", "rpc.ts"].map((name) => join(root, name)), ...sources(join(root, "lib"))].flatMap((path) => inventory(relative(root, path).replaceAll("\\", "/"), readFileSync(path, "utf8"))).sort()
    // Direct/literal syntax only. Types exclude these fields from current SessionState;
    // historical helper reachability requires source tracing, not this syntax count.
    const historicalSites: Record<string, number> = {
        "lib/fork.ts:remapForkedState:extractDistillReplacements": 1,
        "lib/fork.ts:remapForkedState:manage.origins": 1,
        "lib/fork.ts:remapForkedState:manage.revisions": 1,
        "lib/fork.ts:remapForkedState:manage.toolIds": 1,
        "lib/fork.ts:verifyRemappedState:extractDistillReplacements": 2,
        "lib/fork.ts:verifyRemappedState:manage.origins": 2,
        "lib/fork.ts:verifyRemappedState:manage.revisions": 1,
        "lib/fork.ts:verifyRemappedState:manage.toolIds": 2,
        "lib/state/migration.ts:migrateOutputRevisions:manage.toolIds": 1,
        "lib/state/migration.ts:migrateOutputRevisions:extractDistillReplacements": 1,
        "lib/state/migration.ts:migratePersistedStateToV4:manage.revisions": 1,
        "lib/state/migration.ts:validatePersistedV4:manage.revisions": 2,
        "lib/state/output-authority-migration-candidate.ts:buildOutputAuthorityMigrationCandidate:extractDistillReplacements": 4,
        "lib/state/output-authority-transaction-candidate.ts:normalizeHistoricalSidecarBytes:extractDistillReplacements": 1,
        "lib/state/output-authority-transaction-candidate.ts:normalizeHistoricalSidecarBytes:manage.toolIds": 1,
        "lib/state/output-authority-transaction-candidate.ts:normalizeHistoricalSidecarBytes:manage.revisions": 2,
        "lib/state/output-authority-transaction-candidate.ts:normalizeCandidateV6Bytes:extractDistillReplacements": 1,
        "lib/state/persistence.ts:decodeLegacySessionBytes:manage.toolIds": 1,
    }
    const expected = Object.entries(historicalSites).flatMap(([site, count]) => Array<string>(count).fill(site)).sort()
    assert.deepEqual(actual, expected)
})

test("flat-access inventory catches reads and writes, not comments or canonical stream access", () => {
    const hits = inventory("control.ts", `function live(state) {
        state.manage.toolIds.add("c"); const body = state["extractDistillReplacements"].get("c");
        state["manage"]["origins"].delete("c"); state.manage.revisions = {};
        state.outputAuthority.outputs.revisions.c; // state.manage.toolIds is retired
    }`)
    assert.equal(hits.length, 4)
    assert.deepEqual(inventory("control.ts", `function live(state) { state.outputAuthority.outputs.revisions.c; /* state.manage.toolIds */ }`), [])
})

test("block scratch direct/literal accesses are limited to historical APIs, initialization and queue-result scratch", () => {
    const actual = [...["server.ts", "tui.ts", "rpc.ts"].map((name) => join(root, name)), ...sources(join(root, "lib"))].flatMap((path) =>
        inventory(relative(root, path).replaceAll("\\", "/"), readFileSync(path, "utf8"), true)).sort()
    // This is a syntax bound, not alias/data-flow analysis. Lifecycle and public ghost/cacheless
    // contrasts independently establish the current authority claim. These are exact owners,
    // never file-wide exceptions; candidate arrays carry new stored bytes, not public reach.
    const sites: Record<string, number> = {
        "lib/fork.ts:remapForkedState:compressSummaries": 1,
        "lib/fork.ts:verifyRemappedState:compressSummaries": 2,
        "lib/fork.ts:projectForkedCompression:compressSummaries": 2,
        // CP-ctx-074 C-10: policy-only compaction temporarily retains the legacy
        // scratch beside the graph. This is read/restore, never omission authority.
        "lib/host/v2/lifecycle.ts:resetCompactedPolicy:compressSummaries": 2,
        "lib/state/compress-journal.ts:composeLegacyCompressionJournal:compressSummaries": 1,
        "lib/state/compress-journal.ts:convertUnmarkedFloor:compressSummaries": 1,
        "lib/state/migration.ts:migratePersistedStateToV4:compressSummaries": 3,
        "lib/state/output-authority-transaction-candidate.ts:normalizeCandidateV6Bytes:compressSummaries": 6,
        "lib/state/output-authority-transaction-candidate.ts:normalizeHistoricalSidecarBytes:compressSummaries": 2,
        // CP-ctx-056 R-3: 7 -> 8. The added access is the pre-v6 validator's single read of the
        // PRESENT collection, immediately before the historical filter it guards. It is a new
        // reader of the historical field by construction — the repair exists to inspect those
        // bytes before they are silently filtered — so the count moves rather than the site.
        "lib/state/persistence.ts:decodeLegacySessionBytes:compressSummaries": 8,
        "lib/state/state.ts:resetSessionState:compressSummaries": 1,
        "lib/state/state.ts:restoreFromPersistence:compressSummaries": 1,
        "lib/state/utils.ts:resetOnCompaction:compressSummaries": 1,
        "lib/state/staged-queue.ts:installQueueApplication:compressSummaries": 2,
        "lib/state/staged-queue.ts:buildDegradedRecords:compressSummaries": 1,
        // CP-ctx-058 §5.3 step 4: a NEW reader of the same candidate collection
        // `buildDegradedRecords` above writes from. It is the site, not a count move, because
        // denominating a degraded apply in the bytes that route stores requires reading exactly
        // the summaries that route commits — reading any other collection would reintroduce the
        // staged/committed disagreement this landing closes.
        "lib/state/staged-queue.ts:degradedApplicationEffects:compressSummaries": 1,
        "lib/state/bind.ts:bindCommitCandidate:compressSummaries": 1,
    }
    assert.deepEqual(actual, Object.entries(sites).flatMap(([site, count]) => Array<string>(count).fill(site)).sort())
    assert.deepEqual(inventory("control.ts", "function address(state) { return state.compressSummaries; }", true), ["control.ts:address:compressSummaries"])
    assert.deepEqual(inventory("control.ts", "function address(snapshot) { return snapshot.view.activeBlocks; }", true), [])
})

test("inventory explicitly declines aliases, destructuring and dynamic keys, rather than claiming semantic coverage", () => {
    // Confusable unsupported forms: these are NOT proved absent by a clean inventory.
    assert.deepEqual(inventory("index.ts", `function live(state, key) {
        const m = state.manage; m.toolIds;
        const { toolIds } = state.manage;
        state.manage[key];
    }`), [])
    assert.equal(inventory("index.ts", `function live(state) { state.manage["toolIds"]; }`).length, 1)
    const types = ts.createSourceFile("types.ts", readFileSync(join(root, "lib/state/types.ts"), "utf8"), ts.ScriptTarget.Latest, true)
    for (const [name, forbidden] of [["Manage", ["toolIds", "origins", "revisions"]], ["SessionState", ["extractDistillReplacements", "legacyPersistedMigrationPending", "pendingLegacyManageMessageIds"]]] as const) {
        const declaration = types.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === name)
        assert.ok(declaration, `real ${name} declaration found`)
        const members = declaration.members.map((node) => node.name?.getText(types))
        for (const field of forbidden) assert.equal(members.includes(field), false, `${name}.${field} is retired`)
    }
})
