const fs = require("fs")
for (const file of process.argv.slice(2)) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"))
  const floors = j.samples.filter((s) => s.icm && s.icm["owner.floor"] !== undefined)
  for (const s of floors) {
    console.log(`== ${file.split("\\").pop()} step=${s.step} turn=${s.turn} kind=${s.kind} wall=${Math.round(s.wall)} bytes=${s.bytes}`)
    console.log("phases:", Object.entries(s.phases).map(([k, v]) => `${k}=${Math.round(v)}`).join(" "))
    console.log("icm:", Object.entries(s.icm).map(([k, v]) => `${k}=${Math.round(v)}`).join(" "))
    const db = Object.entries(s.counts ?? {}).filter(([k]) => k.startsWith("db")).map(([k, v]) => `${k}=${v}`).join(" ")
    console.log("counts:", db)
    const top = (s.dbq ?? []).slice().sort((a, b) => b[2] - a[2]).slice(0, 6).map((q) => `${q[0]} ${Math.round(q[2])}ms rows=${q[3]} | ${String(q[1]).slice(0, 70)}`)
    console.log("dbq top:\n  " + top.join("\n  "))
  }
  // the sample before the floor request (previous step) for comparison
}
