/** A3/C14 only. Execute pinned host conversion/identity functions, not a copied converter.
 * No host import, native runner, database, provider, or NativeWindow codec is loaded. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import * as AI from "@opencode/ai/effect"
import { Option, Schema } from "effect"
import ts from "typescript"
import { A3_HOST_PIN, hostSource } from "./host-v2-a3-v1"
import { userOnly } from "../.c0/packages/plugin/src/effect/acf-context"

const hashes: Record<string, string> = {}
function source(path: string) {
    const text = hostSource(path)
    hashes[path] = createHash("sha256").update(text).digest("hex")
    return text
}

/** Remove module wiring only; declaration/function bodies execute unmodified. The one
 * unavailable dependency is an explicit throwing NativeWindow decoder, never a permissive
 * substitute. These tests do not claim native-checkpoint lowering. */
function execute(text: string, bindings: Record<string, unknown>, excluded: string[] = []) {
    const file = ts.createSourceFile("pinned-host.ts", text, ts.ScriptTarget.Latest, true)
    const declarations = file.statements.filter((node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return false
        if (ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
            ts.isIdentifier(declaration.name) && excluded.includes(declaration.name.text))) return false
        return true
    }).map((node) => node.getText(file)).join("\n")
    const js = ts.transpileModule(declarations, { compilerOptions: {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    } }).outputText
    const exports = {}
    new Function("exports", ...Object.keys(bindings), js)(exports, ...Object.values(bindings))
    return exports as Record<string, any>
}

function buildHostConversion() {
    // Since Q-AT the pinned sources import the plugin's userOnly classifier; bind C0's portable copy.
    const recent = execute(source("packages/core/src/session/recent-text.ts"), { userOnly })
    const identity = execute(source("packages/core/src/acf/context/identity.ts"), {
        Message: AI.Message, SessionRecentText: recent,
    })
    const snapshot = source("packages/core/src/session/snapshot-coverage.ts")
    const recovered = /export const RECOVERED = ("[^"\n]*")/.exec(snapshot)
    assert.ok(recovered, "source-qualified recovery text exists")
    const convert = execute(source("packages/core/src/session/runner/to-llm-message.ts"), {
        ...AI, Option, Schema, fileURLToPath, userOnly, SessionRecentText: recent,
        SessionSnapshot: { RECOVERED: JSON.parse(recovered[1]) }, ContextIdentity: identity,
        decodeNativeWindow: () => { throw new Error("A3 fake fixture cannot execute the private NativeWindow codec") },
    }, ["decodeNativeWindow"])
    assert.equal(typeof convert.toLLMMessagesWithSources, "function")
    assert.equal(typeof identity.apply, "function")
    return {
        evidence: { hostPin: A3_HOST_PIN, hashes },
        /** Item positions are sampled from RAW rows, before dropItem can change an index. */
        convert(rows: readonly any[], raw: readonly any[], labels: readonly any[], model: any) {
            const value = convert.toLLMMessagesWithSources(rows, model, model.providerID, true,
                identity.items(raw), labels)
            return { messages: value.messages as AI.Message[], sources: value.identities }
        },
        finish(messages: AI.Message[], labels: readonly any[], sources: Map<AI.Message, any>) {
            const final = identity.apply(messages, labels, sources) as AI.Message[]
            return { messages: final, sources: identity.current(final, sources) }
        },
        refused: recent.refused as (row: any) => boolean,
    }
}

let cached: ReturnType<typeof buildHostConversion> | undefined
export function loadA3HostConversion() { return cached ??= buildHostConversion() }
