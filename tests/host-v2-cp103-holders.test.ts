/**
 * CP-ctx-103 gate: every holder in lib/host/v2 that this lexical scan recognizes is classified.
 *
 * The scan recognizes a Map, Set, WeakMap, WeakSet, LifetimeCells or `let` declared at module scope, or directly in the
 * body of a top-level function named create./assemble./make./compose./register./start./open. or of a class. Each must
 * appear in tests/fixtures/icm3-lifetime-holders.json with its disposition (CP-ctx-103 section 1's inventory), so a new
 * one of those shapes cannot land without someone deciding how work that outlives its lifetime treats it.
 *
 * What it does not see (Revision 8, reviews r7): holders in nested closures, mutable object fields (a module object's map
 * members), holders a factory returns as fields, and holders in factories with other names (records/tool-bridge.ts,
 * activation-services.ts). Those are classified by review in CP-ctx-103 section 1, not by this gate; it is a tripwire
 * for the common shapes, not a proof of isolation.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = join(import.meta.dirname, "..", "lib", "host", "v2")
const DISPOSITIONS = new Set(["lifetime", "entry-keyed", "request-keyed", "dedup-own-delete", "entry-matched", "revision-matched",
    "core-evidence", "registry", "activation", "test-seam", "constant", "object-keyed", "immutable-fact", "measurement", "log-dedupe"])
const CTOR = /^(\s*)(?:(?:export\s+)?(?:const|let)|private|readonly|private readonly)\s+(\w+)\s*(?::[^=]*)?=\s*new\s+(Map|Set|WeakMap|WeakSet|LifetimeCells)\b/
const LET = /^(\s*)let\s+(\w+)\b/
const TOP = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+(\w+)|class\s+(\w+)|const\s+(\w+)\s*=)/
const FACTORY = /^(create|assemble|make|compose|register|start|open)/i

export function scanHolders(file: string, text: string): { file: string; name: string; kind: string }[] {
    const found: { file: string; name: string; kind: string }[] = []
    let enclosing: string | undefined
    for (const line of text.split(/\r?\n/)) {
        const top = TOP.exec(line)
        if (top) enclosing = top[2] ? `class ${top[2]}` : top[1] ?? top[3]
        const match = CTOR.exec(line) ?? LET.exec(line)
        if (!match) continue
        const indent = match[1].replace(/\t/g, "    ").length
        const longLived = indent === 0 || (indent === 4 && !!enclosing && (enclosing.startsWith("class ") || FACTORY.test(enclosing)))
        if (longLived) found.push({ file, name: match[2], kind: match[3] ?? "let" })
    }
    return found
}

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : name.endsWith(".ts") ? [path] : []
})

test("CP-103 A2 gate: the holder scan finds a new factory-scope session map and ignores a function-local one (instrument controls)", () => {
    const sample = [
        "export function createSample() {",
        "    const late = new Map<Session.ID, number>()",
        "    let flag = false",
        "    const run = () => {",
        "        const local = new Map<Session.ID, number>()",
        "    }",
        "}",
        "function helper() {",
        "    const scratch = new Map<string, number>()",
        "}",
        "const PROCESS = new Set<string>()",
    ].join("\n")
    assert.deepEqual(scanHolders("sample.ts", sample).map((holder) => holder.name), ["late", "flag", "PROCESS"])
})

test("CP-103 gate: every holder the lexical scan recognizes in lib/host/v2 is classified in CP-ctx-103's inventory", () => {
    const listed = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "icm3-lifetime-holders.json"), "utf8")).holders as
        { file: string; name: string; kind: string; disposition: string; reason: string }[]
    const key = (holder: { file: string; name: string; kind: string }) => `${holder.file} ${holder.kind} ${holder.name}`
    const scanned = files(ROOT).flatMap((path) => scanHolders(relative(ROOT, path).replace(/\\/g, "/"), readFileSync(path, "utf8")))
    const known = new Set(listed.map(key)), present = new Set(scanned.map(key))
    assert.deepEqual(scanned.filter((holder) => !known.has(key(holder))).map(key), [],
        "unclassified holder: decide how work that outlives its lifetime treats it, add it to CP-ctx-103's inventory and the allowlist")
    assert.deepEqual(listed.filter((holder) => !present.has(key(holder))).map(key), [], "stale allowlist entry")
    for (const holder of listed) {
        assert.ok(DISPOSITIONS.has(holder.disposition), `${key(holder)}: unknown disposition ${holder.disposition}`)
        assert.ok(holder.reason.length > 0, `${key(holder)}: no reason`)
    }
})
