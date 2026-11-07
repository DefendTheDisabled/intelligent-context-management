const j = require("bun:jsc")
const t0 = j.totalCompileTime()
function work(n) { let s = 0; for (let i = 0; i < n; i++) { const o = { a: i, b: "x" + (i % 100) }; s += o.a + o.b.length } return s }
let s = 0; for (let r = 0; r < 300; r++) s += work(20000 + r)
// many distinct closures to force more compilation
for (let k = 0; k < 400; k++) { const f = new Function("x", `let s=0; for (let i=0;i<2000;i++) s += (x+i*${k})%7; return s`); for (let r = 0; r < 200; r++) s += f(r) }
console.log(JSON.stringify({ before: t0, after: j.totalCompileTime(), s: s > 0 }))
