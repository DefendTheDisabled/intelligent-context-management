// Diagnostic packet patch for the gap1 timed re-measure (not committed product code).
// node diag-floor.cjs <packet dir> apply|restore
// apply: backs up server.js to server.js.orig, then instruments
//  - the WASM body counter's inner count (every tokenizer call made while the floor hook runs),
//  - the floor-local memo's `priced` (hits/misses by key form),
//  - the request driver's floor hook (a depth flag around options.accounting.floor, plus an end line).
// Lines go to stderr as A4FLOORCOUNT / A4FLOORMEMO / A4FLOOREND JSON.
const fs = require("fs"), path = require("path")
const [dir, mode] = process.argv.slice(2)
const file = path.join(dir, "server.js"), orig = file + ".orig"
if (mode === "restore") { fs.copyFileSync(orig, file); fs.unlinkSync(orig); console.log("restored"); process.exit(0) }
if (fs.existsSync(orig)) throw new Error("already patched (server.js.orig exists)")
let s = fs.readFileSync(file, "utf8")
fs.copyFileSync(file, orig)
const once = (from, to) => {
  const i = s.indexOf(from)
  if (i < 0 || s.indexOf(from, i + 1) >= 0) throw new Error("not exactly once: " + from.slice(0, 80))
  s = s.slice(0, i) + to + s.slice(i + from.length)
}
const prelude = `
globalThis.__a4FloorDepth = 0;
globalThis.__a4Floor = { counts: 0, countMs: 0, memoHits: 0, memoMisses: 0 };
globalThis.__a4Emit = (tag, value) => { try { process.stderr.write(tag + " " + JSON.stringify(value) + "\\n") } catch {} };
globalThis.__a4Frames = () => (new Error().stack ?? "").split("\\n").slice(2, 26)
  .map((line) => (line.match(/at (?:async )?([^ (]+)/) ?? [])[1]).filter((name) => name && !name.startsWith("<"));
globalThis.__a4WrapCount = (fn, id) => (text) => {
  if (!globalThis.__a4FloorDepth) return fn(text);
  const t0 = performance.now(); const r = fn(text); const ms = performance.now() - t0;
  const f = globalThis.__a4Floor; f.counts++; f.countMs += ms;
  globalThis.__a4Emit("A4FLOORCOUNT", { profile: id, len: text.length, ms: Math.round(ms * 1000) / 1000,
    frames: text.length >= 65536 ? globalThis.__a4Frames() : undefined });
  return r;
};
`
// 1. The WASM counter's inner function.
once("return createOrdinaryBodyCounter(counterDescriptor, (text) => {\n    if (text.length === 0)\n      return 0;\n    const bytes = encoder.encode(text);",
  "return createOrdinaryBodyCounter(counterDescriptor, globalThis.__a4WrapCount((text) => {\n    if (text.length === 0)\n      return 0;\n    const bytes = encoder.encode(text);")
once("      throw primaryError;\n    return result;\n  });\n}", "      throw primaryError;\n    return result;\n  }, counterDescriptor.profileId));\n}")
// 2. The floor-local memo.
once("    floorCountPlant?.();\n    const known = memo.get(key);",
  "    floorCountPlant?.();\n    const known = memo.get(key);\n    if (globalThis.__a4FloorDepth) { if (known === undefined) globalThis.__a4Floor.memoMisses++; else globalThis.__a4Floor.memoHits++;\n      globalThis.__a4Emit(\"A4FLOORMEMO\", { form: key[0], len: key.length, hit: known !== undefined }) }")
// 3. The floor hook window.
once("      const result = await options.accounting.floor(input);\n      const returned = { mode: input.mode,",
  "      globalThis.__a4FloorDepth++; const a4t0 = performance.now(); globalThis.__a4Floor = { counts: 0, countMs: 0, memoHits: 0, memoMisses: 0 };\n      let result;\n      try { result = await options.accounting.floor(input) } finally { globalThis.__a4FloorDepth--;\n        globalThis.__a4Emit(\"A4FLOOREND\", { session: input.sessionID, mode: input.mode, ms: Math.round((performance.now() - a4t0) * 1000) / 1000, ...globalThis.__a4Floor }) }\n      const returned = { mode: input.mode,")
// Prelude after the first line (keeps a shebang or banner in place).
const nl = s.indexOf("\n")
s = s.slice(0, nl + 1) + prelude + s.slice(nl + 1)
fs.writeFileSync(file, s)
console.log("patched", file)
