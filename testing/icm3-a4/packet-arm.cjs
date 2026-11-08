// Author: Partner-Opus 2026-11-08T04:30-06:00
// Measurement-only control arms for the gap Phase 2 re-measure (review c747e685 S1), applied to a BUILT packet's
// server.js and restored afterwards, so the controls run in production-mode guard settings with no production switch:
//   g4-off  the cold derive offers nothing (no G4-A product copy, key or offer): the pre-G4-A cost baseline;
//   g5-off  the cold restore mints no seed ticket: the first management request seeds, as before G5;
//   pace-off  cold derivations take no event-loop turn (COLD_SLICE_MS = Infinity): the final cold scope's control;
//   pace-200  a 200 ms slice instead of 50 (the variant arm);
//   restore put the original server.js back and verify its SHA-256 against the packet's A4-PACKET.json.
// Usage: node packet-arm.cjs <packetDir> <g4-off|g5-off|pace-off|pace-200|restore>
const fs = require("fs"), path = require("path"), crypto = require("crypto")
const [dir, mode] = process.argv.slice(2)
const server = path.join(dir, "server.js"), backup = server + ".arm-orig"
const sha = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
const expected = JSON.parse(fs.readFileSync(path.join(dir, "A4-PACKET.json"), "utf8")).serverSha256
if (mode === "restore") {
    if (fs.existsSync(backup)) { fs.copyFileSync(backup, server); fs.unlinkSync(backup) }
    const now = sha(server)
    if (now !== expected) { console.error(`restore: server.js ${now} != packet ${expected}`); process.exit(1) }
    console.log(`restored ${now}`)
    process.exit(0)
}
if (fs.existsSync(backup)) { console.error("an arm is already applied; restore first"); process.exit(1) }
if (sha(server) !== expected) { console.error("server.js is not the packet's; refusing to patch"); process.exit(1) }
const text = fs.readFileSync(server, "utf8")
const edits = {
    "g4-off": [/options\.coldFullRead\s*&&\s*options\.coldDecoded\s*&&\s*coldDecodeShareEnabled\d*\(\)/g, "false"],
    "g5-off": [/if \(coldSeedOff\d*\)\s*return( undefined)?;?/g, "return undefined;"],
    "pace-off": [/(COLD_SLICE_MS\d*) = 50\b/g, "$1 = Infinity"],
    "pace-200": [/(COLD_SLICE_MS\d*) = 50\b/g, "$1 = 200"],
}[mode]
if (!edits) { console.error(`unknown mode ${mode}`); process.exit(1) }
const [pattern, replacement] = edits
const hits = text.match(pattern)?.length ?? 0
if (hits !== 1) { console.error(`${mode}: expected exactly one site, found ${hits}`); process.exit(1) }
fs.copyFileSync(server, backup)
fs.writeFileSync(server, text.replace(pattern, replacement))
console.log(`${mode} applied (${sha(server)})`)
